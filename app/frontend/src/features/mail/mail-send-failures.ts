import type { MailSendHistory } from '@/services/integrations/mail';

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

export interface OptimisticSentAttempt {
  requestKey: string;
  accountId: string;
  timestamp: number;
  subject: string;
  recipient: string;
  snippet: string;
  status: OptimisticMailReplyStatus | 'failed';
  jobId?: string;
  threadId?: string;
}

export function projectOptimisticSentAttempts(
  attempts: readonly OptimisticSentAttempt[],
  formalThreadIds: ReadonlySet<string>,
) {
  const settled = attempts.filter((attempt) =>
    attempt.status === 'sent_syncing' && attempt.threadId && formalThreadIds.has(attempt.threadId),
  );
  const settledKeys = new Set(settled.map(({ requestKey }) => requestKey));
  return { settled, visible: attempts.filter(({ requestKey }) => !settledKeys.has(requestKey)) };
}

export interface OptimisticReplyItem<TMessage extends { id: string }> {
  requestKey: string;
  jobId?: string;
  accountId: string;
  threadId: string;
  status: OptimisticMailReplyStatus;
  matchedMessageId?: string;
  inlineImages?: Record<string, string>;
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
  matchedReplies: Array<{ id: string; reply: OptimisticReplyItem<TMessage> }>;
} {
  if (!optimisticList.length) return { visibleOptimistic: [], matchedRequestKeys: [], matchedReplies: [] };
  const formalIds = new Set(formalEntries.map((item) => item.id));
  const claimedFormalIds = new Set<string>();
  const matchedRequestKeys: string[] = [];
  const matchedReplies: Array<{ id: string; reply: OptimisticReplyItem<TMessage> }> = [];
  const visibleOptimistic: OptimisticReplyItem<TMessage>[] = [];

  for (const item of optimisticList) {
    if (
      item.matchedMessageId &&
      formalIds.has(item.matchedMessageId) &&
      !claimedFormalIds.has(item.matchedMessageId)
    ) {
      claimedFormalIds.add(item.matchedMessageId);
      matchedRequestKeys.push(item.requestKey);
      matchedReplies.push({ id: item.matchedMessageId, reply: item });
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
      matchedReplies.push({ id: matched.id, reply: item });
      continue;
    }
    visibleOptimistic.push(item);
  }
  return { visibleOptimistic, matchedRequestKeys, matchedReplies };
}

/** Local-only screenshot data from the very same MIME parts as the send. */
export function optimisticMailInlineImages(
  files: readonly { content_id?: string | null; content_type?: string | null; content: string }[],
): Record<string, string> {
  return Object.fromEntries(files.flatMap(({ content_id: cid, content_type: mime, content }) =>
    cid && /^[\w.@+-]{1,256}$/.test(cid) &&
    mime && /^image\/(png|jpeg|gif|webp)$/i.test(mime) &&
    content.length <= 2_800_000 && /^[a-z\d+/]+=*$/i.test(content)
      ? [[cid, `data:${mime};base64,${content}`]]
      : [],
  ));
}

export { mailSendPresentation, mailSendRejectionReason } from '../../lib/mail-send-presentation.ts';
