import { DateTimeText } from '@/components/common/datetime';
import { ActionTooltip } from '@/components/common/ActionTooltip';
import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/progress';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import { RefreshCw } from 'lucide-react';
import { useMailSyncStatus } from './MailSyncProvider';
import { lastSyncTimestamp, syncFailureHint, syncProgress, syncProgressLabel } from './mail-sync-status';

export interface MailSyncStatusProps {
  account: { id: string; email?: string | null };
  align?: 'start' | 'end';
  busy?: boolean;
  showProgress?: boolean;
  showStatus?: boolean;
  onRefresh?: () => void;
}

export function MailSyncStatus({
  account,
  align = 'end',
  busy = false,
  showProgress = false,
  showStatus = true,
  onRefresh,
}: MailSyncStatusProps) {
  const { status, unavailable, pending, retry, retryError } = useMailSyncStatus(account.id);
  const accountStatus = !onRefresh;
  const activeStatus = status?.enabled ? status : null;
  const running = activeStatus?.state === 'running';
  const showRefresh = Boolean(onRefresh) && !(showStatus && running);
  const syncing = showProgress && activeStatus?.state === 'running';
  const progress = syncing ? syncProgress(activeStatus) : null;
  const progressLabel = syncing ? syncProgressLabel(activeStatus) : '';
  const lastSyncedAt = lastSyncTimestamp(status);
  const startAligned = align === 'start';
  const statusContent = showStatus && (activeStatus || accountStatus) && (
    <span
      role="status"
      className={cn(
        'inline-flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground',
        startAligned ? 'justify-start' : 'justify-end',
      )}
    >
      {!status ? (
        unavailable ?? '正在读取同步状态…'
      ) : !status.enabled ? (
        <>
          自动同步已关闭
          {lastSyncedAt && (
            <span className="whitespace-nowrap tabular-nums">
              上次同步：<DateTimeText value={lastSyncedAt} mode="precise" />
            </span>
          )}
        </>
      ) : running ? (
        <>
          <Spinner aria-hidden="true" className="size-3.5 shrink-0 motion-reduce:animate-none" />
          同步中
          {progressLabel && <span className="whitespace-nowrap tabular-nums">{progressLabel}</span>}
        </>
      ) : activeStatus?.state === 'failed' ? (
        '邮件同步暂停'
      ) : activeStatus?.state === 'retrying' && activeStatus.error === 'provider_limit' ? (
        '限流，自动重试'
      ) : lastSyncedAt ? (
        <span className="whitespace-nowrap tabular-nums">
          上次同步：
          <DateTimeText value={lastSyncedAt} mode="precise" />
        </span>
      ) : activeStatus?.state === 'retrying' ? (
        '同步暂缓'
      ) : (
        '尚未同步'
      )}
      {activeStatus?.unresolvedBadMessages != null && activeStatus.unresolvedBadMessages > 0 && (
        <span className="whitespace-nowrap text-warning-foreground tabular-nums">
          待修复 {activeStatus.unresolvedBadMessages} 封
        </span>
      )}
    </span>
  );
  return (
    <div
      className={cn(
        'min-w-0 gap-1',
        showProgress ? 'grid' : 'flex flex-wrap items-center',
        activeStatus?.state !== 'failed' && !startAligned && 'justify-items-end text-right',
        startAligned && 'justify-items-start text-left',
      )}
      data-mail-sync-state={activeStatus?.state ?? (accountStatus && status ? 'disabled' : undefined)}
    >
      {showRefresh && (
        <ActionTooltip
          label="刷新邮件列表"
          trigger={
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="text-muted-foreground"
              disabled={busy}
              onClick={onRefresh}
              aria-label={`刷新 ${account.email ?? '收件箱'}`}
            >
              {busy ? (
                <Spinner aria-hidden="true" className="motion-reduce:animate-none" />
              ) : (
                <RefreshCw aria-hidden="true" />
              )}
            </Button>
          }
        />
      )}
      {statusContent}
      {syncing && (
        <Progress
          aria-label="邮件同步进度"
          aria-valuetext={progress ? progressLabel : undefined}
          value={progress?.value ?? null}
          {...(progress ? { max: progress.max } : {})}
          className={cn(
            'w-full [&_[data-slot=progress-indicator]]:bg-transparent [&_[data-slot=progress-indicator]]:bg-(image:--surface-progress-theme-fill)',
            !progress &&
              '[&_[data-slot=progress-indicator]]:w-full motion-safe:[&_[data-slot=progress-indicator]]:animate-pulse',
          )}
        />
      )}
      {activeStatus?.state === 'failed' && (
        <Button
          type="button"
          variant="outline"
          size="xs"
          className="justify-self-start"
          disabled={pending}
          onClick={retry}
          aria-label={`重试同步 ${account.email ?? '此邮箱'}`}
        >
          {pending ? <><Spinner aria-hidden="true" />正在重试…</> : '重试'}
        </Button>
      )}
      {activeStatus?.state === 'failed' && activeStatus.error && (
        <p className="text-xs text-muted-foreground">{syncFailureHint(activeStatus)}</p>
      )}
      {unavailable && (status || !accountStatus) && (
        <p className="text-xs text-muted-foreground">{unavailable}</p>
      )}
      {retryError && (
        <p role="status" className="text-xs text-destructive">
          {retryError}
        </p>
      )}
    </div>
  );
}
