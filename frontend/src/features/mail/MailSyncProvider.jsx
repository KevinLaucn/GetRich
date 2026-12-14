import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Toaster } from '@/components/ui/sonner';
import { createMailSendQueue } from './mail-send-queue';
import {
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
} from './mail-sync-status';

const MailSyncContext = createContext(null);
const activePollInterval = 4_000;
const inactivePollInterval = 30_000;
const seenKey = 'getrich-mail-sync-observed:';
const requestStatus = '暂时无法读取同步进度';

function previousStatus(id) {
  try {
    return normalizeMailSyncStatus(JSON.parse(sessionStorage.getItem(seenKey + id)));
  } catch {
    return null;
  }
}

function rememberStatus(id, status) {
  try {
    sessionStorage.setItem(seenKey + id, JSON.stringify(status));
  } catch {
    /* storage unavailable */
  }
}

export function MailSyncProvider({ children }) {
  const [sendQueue] = useState(createMailSendQueue);
  useLayoutEffect(() => {
    sendQueue.activate();
    function warnWhileSending(event) {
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
  const [accounts, setAccounts] = useState([]);
  const [entries, setEntries] = useState({});
  const [pollRevision, setPollRevision] = useState(0);
  const latest = useRef(new Map());
  const retryRequests = useRef(new Map());
  const version = useRef(new Map());

  const watchAccounts = useCallback((mailboxes) => {
    const next = mailboxes
      .filter(({ id }) => typeof id === 'string' && id)
      .map(({ id, email }) => ({ id, email }));
    setAccounts((current) =>
      current.length === next.length &&
      current.every(({ id, email }, index) => id === next[index].id && email === next[index].email)
        ? current
        : next,
    );
  }, []);

  const apply = useCallback(({ id, email }, payload) => {
    const next = normalizeMailSyncStatus(payload);
    if (!next) return;
    const last = latest.current.get(id) ?? previousStatus(id);
    const event = syncNotification(last, next);
    latest.current.set(id, next);
    const changed = !last || Object.keys(next).some((key) => next[key] !== last[key]);
    if (changed) rememberStatus(id, next);
    setEntries((current) =>
      !changed && current[id]?.status && !current[id]?.unavailable
        ? current
        : { ...current, [id]: { status: next } },
    );
    if (event === 'complete') {
      toast.success('邮件同步完成', {
        id: `mail-sync:${id}:complete:${next.lastManualCompletedAt ?? next.lastCompletedAt}`,
        description: [email, syncCountLabel(next)].filter(Boolean).join(' · '),
      });
    } else if (event === 'failed') {
      toast.error('邮件同步暂停', {
        id: `mail-sync:${id}:failed:${next.finishedAt ?? ''}`,
        description: [email, syncFailureHint(next)].filter(Boolean).join(' · '),
      });
    }
  }, []);

  useEffect(() => {
    if (!accounts.length) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer;
    let inFlight = false;
    async function poll() {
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
          } catch (error) {
            if (signal.aborted || start !== version.current.get(id)) return;
            if (['mail_not_connected', 'mail_sync_unavailable'].includes(error?.code)) {
              apply(account, { enabled: false });
            } else {
              // A temporary status outage does not mean the sync itself failed.
              setEntries((current) => ({
                ...current,
                [id]: { ...current[id], unavailable: requestStatus },
              }));
            }
          }
        }),
      );
      inFlight = false;
      if (signal.aborted) return;
      const fast = accounts.some(({ id }) => {
        const status = latest.current.get(id);
        return !status || status.state === 'idle' || isSyncInProgress(status);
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
  }, [accounts, apply, pollRevision]);

  useEffect(
    () => () => {
      for (const request of retryRequests.current.values()) request.abort();
      retryRequests.current.clear();
    },
    [],
  );

  const retry = useCallback(
    async (id, action = 'retry') => {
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
            if (value.requested) toast.success('已开始重新同步');
            else toast.info(value.state === 'failed' ? '同步已暂停，请先重试。' : '同步正在进行中');
          }
        }
      } catch (error) {
        if (!controller.signal.aborted)
          setEntries((current) => ({
            ...current,
            [id]: {
              ...current[id],
              retryError:
                action === 'resync'
                  ? error.message || '未能启动同步，请稍后再试。'
                  : '未能重试，请稍后再试。',
            },
          }));
      } finally {
        retryRequests.current.delete(id);
        if (!controller.signal.aborted)
          setEntries((current) => ({
            ...current,
            [id]: { ...current[id], pending: false },
          }));
      }
    },
    [accounts, apply],
  );

  return (
    <MailSyncContext.Provider
      value={{ watchAccounts, entries, retry, resync: (id) => retry(id, 'resync'), sendQueue }}
    >
      {children}
      <Toaster position="bottom-right" closeButton containerAriaLabel="工作台通知" />
    </MailSyncContext.Provider>
  );
}

export function useMailSendQueue() {
  return useContext(MailSyncContext).sendQueue;
}

export function useWatchMailSyncAccounts(accounts) {
  const { watchAccounts } = useContext(MailSyncContext) ?? {};
  useEffect(() => {
    if (Array.isArray(accounts)) watchAccounts?.(accounts);
  }, [accounts, watchAccounts]);
}

export function useMailSyncStatus(accountId) {
  const service = useContext(MailSyncContext);
  return {
    ...service?.entries[accountId],
    retry: () => service?.retry(accountId),
    resync: () => service?.resync(accountId),
  };
}
