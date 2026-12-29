import { Spinner } from '@/components/ui/spinner';
import { useEffect, useRef, useState } from 'react';
import { mailSendPresentation } from './mail-send-failures';
import { hasMailFeedback, markMailFeedback } from './mail-feedback-receipts';
import { openMailTarget } from './mail-feedback-navigation';
import { useQuery } from '@tanstack/react-query';
import { notify } from '@/components/common/notifications';
import { Modal } from '@/components/common/Modal';
import { DateTimeText } from '@/components/common/datetime';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { appQueryClient, getCacheSessionGeneration, getMemoryCacheScope } from '@/lib/query-client';
import {
  cancelMailSend,
  readMailSendHistory,
  type MailSendHistory,
} from '@/services/integrations/mail';

const KEY = 'volatile-mail-send-history';
type Entry = MailSendHistory['items'][number];

const reviewedBySession = new Map<string, Set<string>>();
let reviewedGeneration = -1;

function detail(row: Entry): string | null {
  return mailSendPresentation(row.state, row.errorCode).detail;
}

export function invalidateOutboxHistory() {
  void appQueryClient.invalidateQueries({ queryKey: [KEY, getMemoryCacheScope()] });
}

export function useMailOutboxHistory(owner: string, mailbox: string, open: boolean) {
  return useQuery({
    queryKey: [KEY, getMemoryCacheScope(), owner, mailbox],
    queryFn: ({ signal }) => readMailSendHistory(mailbox, signal),
    enabled: Boolean(owner && mailbox),
    staleTime: 8_000,
    gcTime: 30_000,
    retry: false,
    refetchOnMount: 'always',
    refetchOnWindowFocus: 'always',
    refetchInterval: () =>
      open && typeof document !== 'undefined' && document.visibilityState === 'visible'
        ? 2_500
        : false,
    meta: { persist: false },
  });
}

export function MailOutboxHistory({ owner, mailbox, address, history, open, focusedJobId, onClose, onSentJobs }: {
  owner: string; mailbox: string; address: string;
  history: ReturnType<typeof useMailOutboxHistory>;
  open: boolean;
  focusedJobId: string | null;
  onClose: () => void;
  onSentJobs?: (mailbox: string, jobIds: ReadonlySet<string>, signal: AbortSignal) => void;
}) {
  const [cancelling, setCancelling] = useState<string | null>(null);
  const active = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const allRows = history.data?.items ?? [];
  const rows = focusedJobId ? allRows.filter(({ jobId }) => jobId === focusedJobId) : allRows;
  useEffect(() => {
    if (!history.data || history.isError || !onSentJobs) return;
    const jobs = new Set(history.data.items.filter(({ state }) => state === 'sent').map(({ jobId }) => jobId));
    if (!jobs.size) return;
    const controller = new AbortController();
    onSentJobs(mailbox, jobs, controller.signal);
    return () => controller.abort();
  }, [history.data, history.dataUpdatedAt, history.isError, mailbox, onSentJobs]);
  useEffect(() => {
    if (!history.data || history.isError) return;
    const session = getCacheSessionGeneration();
    if (reviewedGeneration !== session) {
      reviewedBySession.clear();
      reviewedGeneration = session;
    }
    const memoryScope = getMemoryCacheScope();
    const scope = JSON.stringify([memoryScope, owner, mailbox]);
    const previous = reviewedBySession.get(scope);
    const reviewed = previous ?? new Set<string>();
    if (!previous) reviewedBySession.set(scope, reviewed);
    const newFindings = history.data.items.filter((entry) => {
      const manual = entry.state === 'unconfirmed' &&
        (entry.errorCode === 'send_unconfirmed' || entry.errorCode === 'send_accepted_unconfirmed');
      if (!entry.deliveryFailure && entry.state !== 'failed' && !manual) return false;
      const key = `${entry.deliveryFailure ? 'bounce' : entry.state}:${entry.jobId}`;
      if (reviewed.has(key)) return false;
      reviewed.add(key);
      // Keep the live task's more specific recovery action. A subsequent
      // provider bounce is new evidence even after a successful submission.
      const id = `mail-outbox:${entry.jobId}`;
      return Boolean(entry.deliveryFailure) || (!notify.has(id) && !hasMailFeedback(id, memoryScope));
    });
    // History remains available everywhere. A passive tab must not replay
    // findings already seen during a background refresh on its next focus.
    if (!newFindings.length || document.visibilityState !== 'visible' || !document.hasFocus()) return;
    for (const entry of newFindings) {
      if (entry.state === 'failed') markMailFeedback(`mail-outbox:${entry.jobId}`, memoryScope);
    }
    const one = newFindings.length === 1 ? newFindings[0] : null;
    const copy = one && !one.deliveryFailure ? mailSendPresentation(one.state, one.errorCode) : null;
    notify.warning({
      id: one ? `mail-outbox:${one.jobId}` : `mail-outbox-history:${mailbox}`,
      event: 'mailSendFailed',
      source: 'mail',
      duration: Infinity,
      title: one ? copy?.title ?? '邮箱服务报告退信' : `有 ${newFindings.length} 封邮件的发送需要查看`,
      description: copy?.detail ?? undefined,
      action: {
        label: '查看发送记录',
        onClick: () => openMailTarget({ folder: '已发送', mailbox, jobId: one?.jobId ?? null }, memoryScope),
      },
    });
  }, [history.data, history.isError, owner, mailbox]);

  async function cancel(row: Entry) {
    if (cancelling || !row.undoUntil || Date.parse(row.undoUntil) <= Date.now()) {
      void history.refetch();
      return;
    }
    setCancelling(row.jobId);
    const session = getCacheSessionGeneration();
    const id = `mail-outbox:${row.jobId}`;
    try {
      const result = await cancelMailSend(row.jobId);
      if (!active.current || session !== getCacheSessionGeneration()) return;
      if (result.cancelled) {
        notify.success({ id, source: 'mail', title: '已撤销发送' });
      } else {
        notify.warning({ id, source: 'mail', title: '这封邮件已无法撤销，请查看最新状态。' });
      }
    } catch {
      if (active.current && session === getCacheSessionGeneration()) {
        notify.error({ id, source: 'mail', title: '撤销结果待确认，请查看最新状态。' });
      }
    } finally {
      if (active.current && session === getCacheSessionGeneration()) {
        setCancelling(null);
        void history.refetch();
      }
    }
  }

  if (!open) return null;
  return (
    <Modal title="发送记录" close={onClose} width="wide">
          <div className="space-y-3">
            <p className="break-all text-sm text-muted-foreground">{address} · 优先显示处理中及待核对的邮件，其他记录保留最近 7 天。</p>
            {history.isPending && (
              <div aria-label="正在读取发送记录" aria-busy="true" role="status" className="space-y-2">
                <Skeleton className="h-4 w-24" /><Skeleton className="h-4 w-40" />
              </div>
            )}
            {history.isError && (
              <div role="status" className="flex flex-wrap items-center gap-2 text-sm">
                {history.data ? '暂时无法刷新，以下为上一次查询结果。' : '暂时无法读取发送记录。'}
                <Button type="button" variant="outline" size="sm" onClick={() => void history.refetch()}>重新读取</Button>
              </div>
            )}
            {!history.isError && !history.isPending && !rows.length && <p className="text-sm text-muted-foreground">此邮箱暂无可显示的发送记录。</p>}
            {rows.length > 0 && (
              <ul className="divide-y divide-border" aria-label="邮件发送状态">
                {rows.map((row) => (
                  <li key={row.jobId} className="flex flex-wrap items-start justify-between gap-2 py-3">
                    <div className="space-y-1">
                      <p className="text-sm font-medium">{mailSendPresentation(row.state, row.errorCode).title}</p>
                      <p className="text-xs text-muted-foreground">
                        提交：<DateTimeText value={row.submittedAt} tooltip={false} fallback="时间未知" /> · 编号 {row.jobId.slice(-8).toUpperCase()}
                      </p>
                      {detail(row) && <p className="text-xs text-muted-foreground">{detail(row)}</p>}
                      {row.state === 'sent' && (
                        <p className="text-xs text-muted-foreground">
                          {row.sentCopyConfirmedAt ? (
                            <>已发送箱已核对 · <DateTimeText value={row.sentCopyConfirmedAt} tooltip={false} /></>
                          ) : '已发送箱尚未核对'}
                        </p>
                      )}
                      {row.deliveryFailure && (
                        <p className="text-xs text-muted-foreground">
                          服务商报告至少一位收件人退信（SMTP {row.deliveryFailure.smtpCode}） · <DateTimeText value={row.deliveryFailure.reportedAt} tooltip={false} />
                        </p>
                      )}
                    </div>
                    {row.state === 'pending' && row.undoUntil && Date.parse(row.undoUntil) > Date.now() && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={history.isError || Boolean(cancelling)}
                        onClick={() => void cancel(row)}
                      >
                        {cancelling === row.jobId ? <><Spinner aria-hidden="true" />正在撤销…</> : '撤销发送'}
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {history.data?.truncated && <p className="text-xs text-muted-foreground">仅显示优先排序后的前 40 条。较早记录可到邮箱的「已发送」核对。</p>}
            <p className="text-xs text-muted-foreground">受理或出现在「已发送」不代表收件人已收到。</p>
          </div>
        </Modal>
  );
}
