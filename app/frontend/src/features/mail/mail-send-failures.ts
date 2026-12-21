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
