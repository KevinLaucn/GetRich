import { useEffect, useMemo, useRef, useState } from 'react';
import { getCacheSessionGeneration } from '@/lib/query-client';
import { readMailSendStatus } from '@/services/integrations/mail';
import { reconcileOptimisticReplies } from './mail-send-failures';
import type { LiveMessageDetail, OptimisticMailReply } from './live-mail-workspace-shared';

interface ReplyReconcileOptions {
  scope: string;
  account: string;
  threadId: string;
  effectiveThreadTarget: string;
  entries: LiveMessageDetail[];
  refreshHead: (options?: { reportError?: boolean }) => Promise<void>;
  optimisticReplies: OptimisticMailReply[];
  onClearOptimisticReply?: (requestKey: string) => void;
}

/** Merge optimistic accepted replies with archived messages. Poll only already
 * accepted jobs; never re-submit a send, and never persist inline previews. */
export function useMailReplyReconcile({
  scope, account, threadId, effectiveThreadTarget, entries, refreshHead,
  optimisticReplies, onClearOptimisticReply,
}: ReplyReconcileOptions) {
  const [replyReceipts, setReplyReceipts] = useState<Record<string, string>>({});
  const { visibleOptimistic, matchedRequestKeys, matchedReplies } = useMemo(
    () => reconcileOptimisticReplies(entries, optimisticReplies.map((item) =>
      item.jobId && replyReceipts[item.jobId]
        ? { ...item, matchedMessageId: replyReceipts[item.jobId] }
        : item,
    )),
    [entries, optimisticReplies, replyReceipts],
  );
  const acceptedReplyJobs = JSON.stringify(visibleOptimistic.flatMap(({ status, jobId }) =>
    status === 'sent_syncing' && jobId ? [jobId] : [],
  ));
  const refreshReplyHead = useRef(refreshHead);
  refreshReplyHead.current = refreshHead;
  useEffect(() => {
    const jobs = JSON.parse(acceptedReplyJobs) as string[];
    if (!jobs.length) return;
    const controller = new AbortController();
    const generation = getCacheSessionGeneration();
    let timer: number | undefined;
    let attempts = 0;
    let checking = false;
    const active = () => !controller.signal.aborted && generation === getCacheSessionGeneration();
    const visible = () => document.visibilityState === 'visible' && navigator.onLine;
    const schedule = () => {
      if (!active() || !visible() || checking || timer !== undefined || attempts >= 16) return;
      // Fast while the just-accepted reply is likely to sync, then back off.
      const delay = Math.min(900 * 2 ** Math.min(attempts, 5), 20_000);
      timer = window.setTimeout(() => { timer = undefined; void check(); }, delay);
    };
    async function check() {
      if (!active() || !visible()) return;
      checking = true;
      attempts++;
      try {
        const receipts = await Promise.all(jobs.map(async (jobId) => {
          const status = await readMailSendStatus(jobId, controller.signal).catch(() => null);
          return status?.state === 'sent' && status.messageId
            ? [jobId, status.messageId] as const
            : null;
        }));
        if (!active()) return;
        setReplyReceipts((current) => {
          const changed = receipts.filter((receipt) => receipt && current[receipt[0]] !== receipt[1]);
          return changed.length
            ? { ...current, ...Object.fromEntries(changed.filter((receipt) => receipt !== null)) }
            : current;
        });
        await refreshReplyHead.current({ reportError: false });
      } finally {
        checking = false;
        schedule();
      }
    }
    const resume = () => {
      if (!visible()) return;
      if (attempts >= 16) attempts = 0;
      schedule();
    };
    schedule();
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('online', resume);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('online', resume);
    };
  }, [acceptedReplyJobs, scope, account, effectiveThreadTarget]);
  const [settledInline, setSettledInline] = useState<{
    scope: string;
    images: Record<string, Record<string, string>>;
  }>();
  const readerKey = JSON.stringify([scope, account, threadId]);
  const currentInline = useMemo(() => {
    const images = new Map<string, Record<string, string>>();
    for (const item of visibleOptimistic) {
      if (item.inlineImages) images.set(item.message.id, item.inlineImages);
    }
    for (const { id, reply } of matchedReplies) {
      if (reply.inlineImages) images.set(id, reply.inlineImages);
    }
    return images;
  }, [visibleOptimistic, matchedReplies]);
  useEffect(() => {
    if (!matchedRequestKeys.length || !onClearOptimisticReply) return;
    // Carry the preview across the atomic row replacement, never into
    // the message query or its persisted snapshot. Bound the memory bridge.
    const images = matchedReplies.flatMap(({ id, reply }) => reply.inlineImages ? [[id, reply.inlineImages] as const] : []);
    if (images.length) setSettledInline((current) => ({
      scope: readerKey,
      images: Object.fromEntries([
        ...Object.entries(current?.scope === readerKey ? current.images : {}),
        ...images,
      ].slice(-4)),
    }));
    for (const key of matchedRequestKeys) {
      onClearOptimisticReply(key);
    }
  }, [matchedRequestKeys, matchedReplies, onClearOptimisticReply, readerKey]);
  const optimisticStatusById = useMemo(
    () => new Map(visibleOptimistic.map((item) => [item.message.id, item.status])),
    [visibleOptimistic],
  );
  const rawMessages = useMemo(
    () =>
      [...entries, ...visibleOptimistic.map((item) => item.message)].sort(
        (a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0),
      ),
    [entries, visibleOptimistic],
  );
  return { rawMessages, currentInline, optimisticStatusById, settledInline, readerKey };
}
