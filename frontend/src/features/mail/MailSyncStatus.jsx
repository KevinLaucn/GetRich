import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import { useMailSyncStatus } from './MailSyncProvider';
import { lastSyncTimestamp, syncFailureHint } from './mail-sync-status';

const syncTimeFormat = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

export function MailSyncStatus({ account, align = 'end', busy = false, onRefresh }) {
  const { status, unavailable, pending, retry, retryError } = useMailSyncStatus(account.id);
  if (status?.enabled === false) return null;
  if (!status && !busy) {
    return unavailable ? <p className="text-xs text-muted-foreground">{unavailable}</p> : null;
  }
  const running = busy || status?.state === 'running';
  const lastSyncedAt = status ? lastSyncTimestamp(status) : null;
  const startAligned = align === 'start';
  const statusContent = (
    <span
      role="status"
      className={cn(
        'inline-flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground',
        startAligned ? 'justify-start' : 'justify-end',
      )}
    >
      {running ? (
        <>
          <Spinner aria-hidden="true" className="size-3.5 shrink-0 motion-reduce:animate-none" />
          同步中
        </>
      ) : status?.state === 'failed' ? (
        '邮件同步暂停'
      ) : lastSyncedAt ? (
        <span className="whitespace-nowrap tabular-nums">
          上次同步：
          <time dateTime={lastSyncedAt}>{syncTimeFormat.format(new Date(lastSyncedAt))}</time>
        </span>
      ) : status?.state === 'retrying' ? (
        '同步暂缓'
      ) : (
        '尚未同步'
      )}
    </span>
  );
  return (
    <div
      className={cn(
        'grid min-w-0 gap-1',
        status?.state !== 'failed' && !startAligned && 'justify-items-end text-right',
        startAligned && 'justify-items-start text-left',
      )}
      data-mail-sync-state={running ? 'running' : status?.state}
    >
      {onRefresh && status?.state !== 'failed' ? (
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="h-auto cursor-pointer p-0 text-xs font-normal text-muted-foreground hover:bg-transparent hover:text-foreground"
          disabled={running}
          onClick={onRefresh}
          aria-label={`刷新 ${account.email ?? '收件箱'}`}
        >
          {statusContent}
        </Button>
      ) : (
        statusContent
      )}
      {status?.state === 'failed' && (
        <Button
          type="button"
          variant="outline"
          size="xs"
          className="justify-self-start"
          disabled={pending}
          onClick={retry}
          aria-label={`重试同步 ${account.email ?? '此邮箱'}`}
        >
          {pending ? '正在重试…' : '重试'}
        </Button>
      )}
      {status?.state === 'failed' && status.error && (
        <p className="text-xs text-muted-foreground">{syncFailureHint(status)}</p>
      )}
      {unavailable && <p className="text-xs text-muted-foreground">{unavailable}</p>}
      {retryError && (
        <p role="status" className="text-xs text-destructive">
          {retryError}
        </p>
      )}
    </div>
  );
}
