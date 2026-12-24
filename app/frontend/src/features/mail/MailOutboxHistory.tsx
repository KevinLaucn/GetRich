import { useEffect, useRef, useState } from 'react';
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
const labels: Record<Entry['state'], string> = {
  pending: '等待发送',
  running: '正在发送',
  sent: '邮箱服务已受理',
  cancelled: '已撤销',
  failed: '未发送',
  unconfirmed: '发送结果待核对',
};

const reviewedBySession = new Map<string, Set<string>>();
let reviewedGeneration = -1;

function detail(row: Entry): string | null {
  if (row.state === 'unconfirmed') return '请与邮箱的「已发送」核对。这条记录不会自动重发。';
  if (row.state === 'pending' && row.errorCode === 'provider_auth_retry') return '邮箱凭据已刷新，等待安全重试一次。';
  if (row.state === 'failed' && row.errorCode === 'provider_configuration_invalid') return 'Google Cloud 应用凭据配置有误，邮件未发送。';
  if (row.state === 'failed' && row.errorCode === 'provider_limit') return '邮箱服务限流，未发送。';
  if (row.state === 'failed' && row.errorCode === 'mail_draft_conflict') return '邮箱草稿版本已更改，邮件未发送。';
  if (row.state === 'failed' && row.errorCode === 'mail_draft_not_found') return '邮箱草稿已不存在，邮件未发送。';
  if (row.state === 'failed' && row.errorCode === 'identity_changed_reauth_required') return '发件邮箱授权已变更，邮件未发送。请核实草稿后重新提交。';
  if (row.state === 'pending' && row.errorCode === 'database_unavailable') return '服务暂时无法读取数据库，等待安全恢复。';
  if (row.state === 'failed' && row.errorCode === 'database_unavailable') return '数据库暂不可用，邮件未发送。';
  if (row.state === 'failed' && row.errorCode === 'invalid_response') return '邮箱服务返回的草稿数据不完整，邮件未发送。';
  if (row.state === 'failed' && row.errorCode === 'mail_draft_check_unavailable') return '邮箱服务暂时无法核对草稿，邮件未发送。';
  if (row.state === 'failed' && row.errorCode === 'send_preflight_interrupted') return '发送准备多次中断，邮件尚未提交给邮箱服务。';
  if (row.state === 'failed' && ['provider_auth', 'mail_not_connected', 'provider_not_found', 'integration_disabled'].includes(row.errorCode ?? '')) {
    return '请检查发件邮箱连接。这条记录不会自动重发。';
  }
  if (row.errorCode === 'mail_sent_archive_failed' || row.errorCode === 'mail_sent_archive_pending') {
    return '发送已受理，归档尚未确认。';
  }
  return null;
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

export function MailOutboxHistory({ owner, mailbox, address, history, open, focusedJobId, onOpen, onClose, onSentJobs }: {
  owner: string; mailbox: string; address: string;
  history: ReturnType<typeof useMailOutboxHistory>;
  open: boolean;
  focusedJobId: string | null;
  onOpen: () => void;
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
    const scope = JSON.stringify([getMemoryCacheScope(), owner, mailbox]);
    const previous = reviewedBySession.get(scope);
    const findings = history.data.items.flatMap((entry) => {
      if (entry.deliveryFailure) return [{ id: `bounce:${entry.jobId}`, job: entry.jobId, bounce: true }];
      return entry.state === 'failed' || entry.state === 'unconfirmed'
        ? [{ id: `${entry.state}:${entry.jobId}`, job: entry.jobId, bounce: false }] : [];
    });
    const newFindings = previous
      ? findings.filter(({ id }) => !previous.has(id))
      : findings;
    if (!previous) {
      reviewedBySession.set(scope, new Set(findings.map(({ id }) => id)));
    } else {
      for (const { id } of newFindings) previous.add(id);
    }
    if (newFindings.length === 0) return;
    const one = newFindings.length === 1 ? newFindings[0] : null;
    notify.warning({
      id: one ? `mail-outbox:${one.job}` : `mail-outbox-history:${mailbox}`,
      event: 'mailSendFailed',
      source: 'mail',
      title: one
        ? (one.bounce ? '邮箱服务报告退信' : '有一封邮件的发送需要查看')
        : `有 ${newFindings.length} 封邮件的发送需要查看`,
      action: {
        label: '查看发送记录',
        onClick: () => {
          if (active.current && session === getCacheSessionGeneration()) onOpen();
        },
      },
    });
  }, [history.data, history.isError, owner, mailbox, onOpen]);

  async function cancel(row: Entry) {
    if (cancelling || !row.undoUntil || Date.parse(row.undoUntil) <= Date.now()) {
      void history.refetch();
      return;
    }
    setCancelling(row.jobId);
    const session = getCacheSessionGeneration();
    try {
      const result = await cancelMailSend(row.jobId);
      if (!active.current || session !== getCacheSessionGeneration()) return;
      if (result.cancelled) {
        notify.success({ source: 'mail', title: '已撤销发送。' });
      } else {
        notify.warning({ source: 'mail', title: '这封邮件已无法撤销，请查看最新状态。' });
      }
    } catch {
      if (active.current && session === getCacheSessionGeneration()) {
        notify.error({ source: 'mail', title: '撤销结果待确认，请查看最新状态。' });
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
                      <p className="text-sm font-medium">{labels[row.state]}</p>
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
                        {cancelling === row.jobId ? '正在撤销…' : '撤销发送'}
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
