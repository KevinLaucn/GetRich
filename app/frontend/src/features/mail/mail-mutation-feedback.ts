import type { NotificationInput } from '@/components/common/notifications';
import type { MailMutationAction } from './mail-mutation-projection';

export type MailMutationResult = 'success' | 'failed' | 'partial' | 'unknown';

const verbs: Record<MailMutationAction, string> = {
  trash: '移至废纸篓', restore: '移回收件箱', archive: '归档', restoreArchive: '移回收件箱',
  spam: '移至垃圾邮件', read: '标为已读', unread: '标为未读', star: '收藏', unstar: '取消收藏',
};

export const mailSuccessLabel = (action: MailMutationAction) => `已${verbs[action]}`;

/** A lost admission response is not a confirmed rejection. Never display a raw transport error. */
export function mailMutationFailure(error: unknown): Exclude<MailMutationResult, 'success'> {
  const { code, status, mutationTerminal } =
    (error as { code?: string; status?: number; mutationTerminal?: boolean } | null) ?? {};
  if (code === 'mail_mutation_partial') return 'partial';
  if (mutationTerminal) return 'failed';
  return code === 'mail_mutation_pending' || !status || status >= 500 || status === 408 ? 'unknown' : 'failed';
}

export function mailMutationFeedback(
  action: MailMutationAction, result: MailMutationResult, reconciled: boolean,
): NotificationInput | null {
  const verb = verbs[action];
  if (result === 'success') {
    if (['read', 'unread', 'star', 'unstar'].includes(action)) return null;
    return { tone: 'success', placement: 'top', title: mailSuccessLabel(action) };
  }
  if (result === 'unknown') {
    return { tone: 'info', placement: 'top', title: `${verb}结果待确认，请稍后核对` };
  }
  return {
    tone: result === 'partial' ? 'warning' : 'error', placement: 'corner',
    title: result === 'partial' ? `${verb}未全部完成` : `${verb}失败`,
    description: reconciled ? '请核对刷新后的邮件状态。' : '暂时无法核对最新状态，请稍后刷新。',
  };
}

export function mailBatchFeedback(action: MailMutationAction, results: MailMutationResult[]): NotificationInput {
  const verb = verbs[action];
  const counts = { success: 0, failed: 0, partial: 0, unknown: 0 };
  for (const result of results) counts[result]++;
  const { success, failed, partial, unknown } = counts;
  const done = `${mailSuccessLabel(action)} ${success} 个会话`;
  if (!failed && !partial) {
    if (!unknown) return { tone: 'success', placement: 'top', title: done };
    return {
      tone: 'info', placement: 'top',
      title: `${success ? done + '，另有 ' : verb + ' · '}${unknown} 个待确认`,
    };
  }
  const details = [
    failed && `${failed} 个失败`,
    partial && `${partial} 个未全部完成`,
    unknown && `${unknown} 个待确认`,
  ].filter(Boolean).join('，');
  return {
    tone: failed === results.length ? 'error' : 'warning', placement: 'corner',
    title: success ? done : failed === results.length ? `${verb}失败` : `${verb}未全部完成`,
    description: `${success ? '另有 ' : ''}${details}。请核对最新状态。`,
  };
}
