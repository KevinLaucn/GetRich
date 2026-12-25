import { useEffect, useRef } from 'react';
import { notify } from '@/components/common/notifications';
import { appQueryClient, getMemoryCacheScope, queryKeys, syncMailThreadUnreadCache } from '@/lib/query-client';
import { awaitMailMutation, readMailThread, updateMailUnread } from '@/services/integrations/mail';
import type { BaseThread } from '@/services/http-client';
import { isMailHeaderVisible } from './mail-visible-read';
import { canClearThreadUnread, canRearmReadAck, isTransientReadAckFailure, readAckRetryCooldownMs } from './mail-read-state';
import { beginMailReadProjection, clearMailReadProjection, mailReadObservations, updateMailReadProof } from './mail-read-projection';
import { getErrorInfo, type OpenedThread, type LiveMessageDetail } from './live-mail-workspace-shared';
import type { useLiveMailPage } from './useLiveMailPage';

type ReaderPage = ReturnType<typeof useLiveMailPage<LiveMessageDetail, 'messages'>>;
interface VisibleReadAckOptions {
  account: string;
  address: string;
  aliases?: string[];
  scope: string;
  thread: OpenedThread;
  revision: string | null;
  canWrite: boolean;
  page: Pick<ReaderPage, 'error' | 'pages' | 'cursor' | 'source' | 'updateEntry' | 'refresh'>;
  rawMessages: LiveMessageDetail[];
  messages: LiveMessageDetail[];
  isDiskSnapshot: boolean;
  activeOriginalThreadId: string | null;
  mutationPending: boolean;
  readObservations: ReturnType<typeof mailReadObservations>;
  setUnread: (thread: BaseThread, unread: boolean, beforeSubmit?: Promise<unknown>, knownMessageIds?: readonly string[]) => Promise<boolean>;
}

/** DOM visibility is only evidence to enqueue a read acknowledgement. The
 * archived state/explicit manual operation remains the authority. */
export function useMailVisibleReadAck({
  account, address, aliases, scope, thread, revision, canWrite, page,
  rawMessages, messages, isDiskSnapshot, activeOriginalThreadId,
  mutationPending, readObservations, setUnread,
}: VisibleReadAckOptions) {
  const readRoot = useRef<HTMLElement>(null);
  const readRequests = useRef(new Set<string>());
  const readRetryAfter = useRef(new Map<string, number>());
  const readQueue = useRef<Promise<unknown>>(Promise.resolve());
  const preserveManualUnread = useRef(false);
  const readUpdateEntry = useRef(page.updateEntry);
  readUpdateEntry.current = page.updateEntry;
  const readRefresh = useRef(page.refresh);
  readRefresh.current = page.refresh;
  const readBlocked = Boolean(page.error || mutationPending);
  const ownAddresses = new Set([address, ...(aliases ?? [])].map((item) => item.trim().toLowerCase()).filter(Boolean));
  const candidates = new Map(rawMessages
    .filter((message) => message.unread === true && message.sent !== true &&
      message.from.some(({ email }) => Boolean(email.trim())) &&
      !message.from.some(({ email }) => ownAddresses.has(email.trim().toLowerCase())))
    .map((message) => [message.id, message.originalThreadId ?? thread.id]));
  const candidateRevision = JSON.stringify([...candidates]);
  const completeReadState = page.pages > 0 && !page.cursor && !page.error &&
    activeOriginalThreadId === null && !isDiskSnapshot && page.source !== 'sqlite';
  const currentReadState = useRef({ account, canWrite, scope, messages: rawMessages, completeReadState });
  currentReadState.current = { account, canWrite, scope, messages: rawMessages, completeReadState };
  useEffect(() => {
    if (!readObservations?.size) return;
    if (!completeReadState) {
      updateMailReadProof(scope, account, thread.id);
      return;
    }
    const unread = rawMessages.filter((message) => !message.id.startsWith('optimistic:') && message.unread !== false);
    if (unread.length) {
      updateMailReadProof(scope, account, thread.id,
        unread.every((message) => message.unread === true && readObservations.has(message.id))
          ? { revision, ids: unread.map(({ id }) => id) } : undefined);
    }
  }, [account, completeReadState, rawMessages, readObservations, revision, scope, thread.id]);
  const effectiveUnread = messages.some((message) => message.unread === true) ||
    ((!messages.length || !!page.cursor || !!page.error || activeOriginalThreadId !== null ||
      messages.some((message) => message.unread == null)) && thread.unread);

  async function toggleThreadUnread() {
    const desired = !effectiveUnread;
    // Serialize an explicit action after any in-flight view acknowledgment:
    // a late automatic request must not undo a manual mark-unread.
    preserveManualUnread.current = true;
    clearMailReadProjection(scope, account, thread.id);
    const previous = readQueue.current;
    const action = setUnread({ ...thread, unread: effectiveUnread }, desired, previous,
      rawMessages.filter(message => !message.id.startsWith('optimistic:')).map(message => message.id));
    readQueue.current = action;
    await action;
  }

  useEffect(() => {
    const root = readRoot.current;
    const viewport = root?.closest('.workspace-split-scroll');
    if (!root || !viewport || !canWrite || readBlocked || preserveManualUnread.current || isDiskSnapshot) return;
    // Scroll-driven rerenders can recreate arrays and callbacks. Observe the
    // same headers until the actual unread candidates (identity + source) change.
    const candidates = new Map<string, string>(JSON.parse(candidateRevision));
    if (!candidates.size) return;

    const selector = '.mx-thread-header[data-workspace-row]';
    let headers: HTMLElement[] = [];
    const intersecting = new Set<HTMLElement>();
    let frame = 0;
    let retryTrigger: string | undefined;
    let refreshGeometry = false;
    const handleVisibility = (event?: Event, forceRefresh = false) => {
      if (event?.type === 'online' || (event && retryTrigger !== 'online')) retryTrigger = event.type;
      // Intersections can be temporarily stale on tab restore or a reader
      // reflow. Non-scroll events may recheck once, not every scroll frame.
      refreshGeometry ||= forceRefresh || Boolean(event && event.type !== 'scroll');
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const trigger = retryTrigger;
        retryTrigger = undefined;
        const recheck = refreshGeometry;
        refreshGeometry = false;
        if (navigator.onLine === false) return;
        const visibleCandidates = observer && !recheck ? intersecting : headers;
        if (observer && !recheck && !intersecting.size) return;
        const viewportRect = viewport.getBoundingClientRect();
        for (const header of visibleCandidates) {
          const id = header.dataset.workspaceRow;
          const target = id ? candidates.get(id) : undefined;
          if (!id || !target || preserveManualUnread.current || readRequests.current.has(id) ||
              !canRearmReadAck(readRetryAfter.current.get(id), trigger) ||
              !isMailHeaderVisible(header, viewport, viewportRect)) continue;
          const attempt = beginMailReadProjection(scope, account, thread.id, id);
          if (!attempt) continue;
          const { settle, isActive } = attempt;
          readRequests.current.add(id);
          readQueue.current = readQueue.current.then(async () => {
            const isCurrent = () => {
              const current = currentReadState.current;
              return isActive() && header.isConnected && !preserveManualUnread.current && current.canWrite &&
                getMemoryCacheScope() === scope && current.scope === scope && current.account === account &&
                navigator.onLine !== false && isMailHeaderVisible(header, viewport);
            };
            const confirm = () => {
              if (!settle('confirmed')) return;
              readRetryAfter.current.delete(id);
              if (getMemoryCacheScope() !== scope || preserveManualUnread.current) return;
              const current = currentReadState.current;
              readUpdateEntry.current(id, (item) => ({ ...item, unread: false }));
              void syncMailThreadUnreadCache({
                accountId: account,
                threadId: thread.id,
                unread: false,
                patchList: canClearThreadUnread(current.messages, id, current.completeReadState),
                cancelRefetch: false,
              });
            };
            try {
              const acknowledged = isCurrent();
              if (acknowledged) {
                // Admission responses can be lost after a durable job is created.
                // Do not POST twice; the failure path verifies authoritative state.
                await (async () => {
                  const receipt = await updateMailUnread(account, target, false, id);
                  try { await awaitMailMutation(account, receipt, scope); }
                  catch (error) {
                    // Admission already happened; read acknowledgments must not
                    // issue another POST when status polling fails.
                    throw Object.assign(new Error(getErrorInfo(error).message), {
                      code: getErrorInfo(error).code === 'mail_mutation_pending' ? 'mail_mutation_pending' : 'mail_mutation_partial',
                      mutationTerminal: (error as { mutationTerminal?: boolean } | null)?.mutationTerminal,
                    });
                  }
                })();
              }
              if (acknowledged) confirm();
              else {
                settle();
                readRequests.current.delete(id);
              }
            } catch (error) {
              const code = getErrorInfo(error).code;
              if (code === 'mail_mutation_pending' || code === 'mail_mutation_partial') {
                const terminal = (error as { mutationTerminal?: boolean } | null)?.mutationTerminal === true;
                settle(terminal ? undefined : 'unknown');
                if (getMemoryCacheScope() === scope) {
                  void appQueryClient.invalidateQueries({ queryKey: queryKeys.mail.lists(account), refetchType: 'none' });
                  if (code === 'mail_mutation_partial') {
                    void readRefresh.current();
                    notify.warning({ title: '未能完全标记为已读，正在核对服务器状态。' });
                  }
                }
                return;
              }
              let outcome: boolean | undefined;
              if (isTransientReadAckFailure(error)) {
                // A lost response is not proof that the mail provider rejected the change.
                // Consult the server archive without issuing another mutation.
                for (const delay of [800, 2_500]) {
                  await new Promise((resolve) => setTimeout(resolve, delay));
                  if (getMemoryCacheScope() !== scope || preserveManualUnread.current) break;
                  try {
                    const result = await readMailThread(
                      account, target, null, AbortSignal.timeout(5_000), true, 'original_thread',
                    );
                    outcome = result.messages.find((message) => message.id === id)?.unread ?? undefined;
                    if (outcome === false) break;
                  } catch {
                    outcome = undefined;
                  }
                }
                if (outcome === false) {
                  confirm();
                  return;
                }
                readRequests.current.delete(id);
                readRetryAfter.current.set(id, Date.now() + readAckRetryCooldownMs);
              } else {
                outcome = true;
              }
              settle(outcome === true ? undefined : 'unknown');
              if (header.isConnected && getMemoryCacheScope() === scope && !preserveManualUnread.current) {
                notify.error({
                  id: `mail-read:${account}:${id}`,
                  title: outcome === true
                    ? `未能标记为已读：${getErrorInfo(error).message}`
                    : '已读状态待确认，稍后将以服务器状态为准。',
                });
              }
            }
          });
        }
      });
    };

    const observer = typeof IntersectionObserver === 'function'
      ? new IntersectionObserver((entries) => {
        for (const entry of entries) {
          const header = entry.target as HTMLElement;
          if (entry.isIntersecting && root.contains(header)) intersecting.add(header);
          else intersecting.delete(header);
        }
        handleVisibility();
      }, { root: viewport, threshold: [0, 0.25, 1] })
      : null;
    const observeHeaders = () => {
      observer?.disconnect();
      intersecting.clear();
      headers = Array.from(root.querySelectorAll<HTMLElement>(selector))
        .filter((header) => candidates.has(header.dataset.workspaceRow ?? ''));
      for (const header of headers) observer?.observe(header);
      handleVisibility(undefined, true);
    };
    // Collapsed historical groups can mount their headers after the query settles.
    const changes = new MutationObserver((records) => {
      if (records.some(({ addedNodes, removedNodes }) =>
        [...addedNodes, ...removedNodes].some((node) =>
          node instanceof Element && (node.matches(selector) || node.querySelector(selector)),
        ),
      )) observeHeaders();
    });
    changes.observe(root, { childList: true, subtree: true });
    observeHeaders();
    viewport.addEventListener('scroll', handleVisibility, { passive: true });
    window.addEventListener('resize', handleVisibility);
    window.addEventListener('focus', handleVisibility);
    window.addEventListener('online', handleVisibility);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      changes.disconnect();
      observer?.disconnect();
      cancelAnimationFrame(frame);
      viewport.removeEventListener('scroll', handleVisibility);
      window.removeEventListener('resize', handleVisibility);
      window.removeEventListener('focus', handleVisibility);
      window.removeEventListener('online', handleVisibility);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [account, candidateRevision, canWrite, isDiskSnapshot, readBlocked, scope, thread.id]);

  return { readRoot, effectiveUnread, toggleThreadUnread };
}
