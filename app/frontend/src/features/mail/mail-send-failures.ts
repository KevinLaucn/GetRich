import type { MailSendHistory } from '@/services/integrations/nylas';

export type MailSendHistoryEntry = MailSendHistory['items'][number];
export type MailRowSendFailure = '未发送' | '退信';

/**
 * Never infer delivery state from a timeout, subject, participant, or date.
 * A definite failure has no provider Sent message, so it is a separate
 * attempt (not a thread) in the same list. Bounces annotate verified rows.
 */
export function projectMailSendFailures(rows: ReadonlyArray<MailSendHistoryEntry>) {
  const failedAttempts = rows.filter((row) => row.state === 'failed');
  const bounced = rows.filter((row) => row.state === 'sent' && row.deliveryFailure);
  const failureCount = failedAttempts.length + bounced.length;
  return {
    failedAttempts,
    bouncedThreadIds: new Set(bounced.flatMap((row) => row.deliveryFailure?.threadIds ?? [])),
    failureCount,
    hasFailure: failureCount > 0,
  };
}

export type OptimisticMailReplyStatus = 'sending' | 'unconfirmed' | 'sent_syncing';

export interface OptimisticReplyItem<TMessage extends { id: string }> {
  requestKey: string;
  jobId?: string;
  accountId: string;
  threadId: string;
  status: OptimisticMailReplyStatus;
  matchedMessageId?: string;
  message: TMessage;
}

/**
 * Replace an optimistic reply ONLY when the formal message in the thread matches
 * an authoritative identifier (`matchedMessageId` from send status, or explicit
 * `requestKey` / `sendJobId` on the formal message). Never guess by `sent: true`,
 * body, or timestamp.
 */
export function reconcileOptimisticReplies<TMessage extends { id: string }>(
  formalEntries: readonly TMessage[],
  optimisticList: readonly OptimisticReplyItem<TMessage>[],
): {
  visibleOptimistic: OptimisticReplyItem<TMessage>[];
  matchedRequestKeys: string[];
} {
  if (!optimisticList.length) return { visibleOptimistic: [], matchedRequestKeys: [] };
  const formalIds = new Set(formalEntries.map((item) => item.id));
  const claimedFormalIds = new Set<string>();
  const matchedRequestKeys: string[] = [];
  const visibleOptimistic: OptimisticReplyItem<TMessage>[] = [];

  for (const item of optimisticList) {
    if (
      item.matchedMessageId &&
      formalIds.has(item.matchedMessageId) &&
      !claimedFormalIds.has(item.matchedMessageId)
    ) {
      claimedFormalIds.add(item.matchedMessageId);
      matchedRequestKeys.push(item.requestKey);
      continue;
    }
    const matched = formalEntries.find((msg) => {
      if (claimedFormalIds.has(msg.id) || msg.id.startsWith('optimistic:')) return false;
      const meta = msg as TMessage & { requestKey?: string; sendJobId?: string };
      if (meta.requestKey && meta.requestKey === item.requestKey) return true;
      if (item.jobId && meta.sendJobId && meta.sendJobId === item.jobId) return true;
      return false;
    });
    if (matched) {
      claimedFormalIds.add(matched.id);
      matchedRequestKeys.push(item.requestKey);
      continue;
    }
    visibleOptimistic.push(item);
  }
  return { visibleOptimistic, matchedRequestKeys };
}
