import { useState } from 'react';
import { ArrowLeft, ChevronRight, ExternalLink, RotateCcw } from 'lucide-react';
import { DateTimeText } from '@/components/common/datetime';
import { notify } from '@/components/common/notifications';
import { SegmentedControl } from '@/components/common/SegmentedControl';
import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { Modal } from '@/components/common/Modal';
import { Badge } from '@/components/reui/badge';
import { Button } from '@/components/ui/button';
import { DialogFooter } from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { taskDetailPath } from '@/config/page-paths';
import { navigateTo } from '@/lib/browser-navigation';
import { getMemoryCacheScope } from '@/lib/query-client';
import type { RoutineRun } from '@/generated/api/types.gen';
import { retryRoutine, routineError } from '@/services/routines';
import { refreshRoutines, useRoutineHistory } from './useRoutines';
import { actions, triggers } from './studio/catalog';
import { ActionConfirmation } from './studio/ActionConfirmation';

export type HistoryTarget = { taskId?: string; ruleId?: string; run?: RoutineRun };
const pageSize = 8;
const statuses: Record<string, [string, string]> = {
  succeeded: ['成功', 'success-light'],
  failed: ['失败', 'destructive-light'],
  pending: ['排队中', 'secondary'],
  running: ['执行中', 'info-light'],
  waiting: ['等待中', 'warning-light'],
};

function RunStatus({ status }: { status: string }) {
  const [label, variant] = statuses[status] ?? ['未知', 'secondary'];
  return <Badge variant={variant}>{label}</Badge>;
}

export function RunRow({ run, onSelect }: { run: RoutineRun; onSelect: () => void }) {
  const summary = run.steps.find((step) => step.taskTitle)?.taskTitle ?? run.steps.at(-1)?.summary;
  return (
    <WorkspaceAction
      className="flex w-full items-center gap-3 py-3 text-left text-sm hover:bg-muted"
      onClick={onSelect}
    >
      <RunStatus status={run.status} />
      <span className="min-w-0 flex-1 truncate">
        <span className="font-medium">{run.name}</span>
        <span className="ml-3 text-xs text-muted-foreground">{summary}</span>
      </span>
      <DateTimeText
        value={run.createdAt}
        className="text-xs text-muted-foreground"
        tooltip={false}
      />
      <ChevronRight className="size-4 text-muted-foreground" aria-hidden="true" />
    </WorkspaceAction>
  );
}

export function RoutineHistoryDialog({
  target,
  onClose,
}: {
  target: HistoryTarget;
  onClose: () => void;
}) {
  const history = useRoutineHistory(target.taskId, target.ruleId);
  const [filter, setFilter] = useState('all');
  const [page, setPage] = useState(0);
  const [selection, setSelection] = useState(target.run);
  const [retrying, setRetrying] = useState(false);
  const [confirmRetry, setConfirmRetry] = useState<string>();
  const runs = history.data?.pages.flatMap((p) => p.runs) ?? [];
  const selected = target.taskId
    ? runs[0]
    : (runs.find((r) => r.id === selection?.id) ?? selection);
  const retryBlocked = selected?.steps.some((step) => step.retryBlocked);
  const filtered = runs.filter((r) => filter === 'all' || r.status === filter);
  const current = Math.max(0, Math.min(page, Math.ceil(filtered.length / pageSize) - 1));
  const end = (current + 1) * pageSize;
  const more = filtered.length > end;
  const scope = getMemoryCacheScope();
  async function retry(run: RoutineRun) {
    if (retrying || retryBlocked || scope !== getMemoryCacheScope()) return;
    setRetrying(true);
    try {
      await retryRoutine(run.id);
      setConfirmRetry(undefined);
      await refreshRoutines(scope);
    } catch (error) {
      if (scope !== getMemoryCacheScope()) return;
      notify.error({ title: routineError(error, '重试未成功，请检查运行状态') });
    } finally {
      setRetrying(false);
    }
  }
  if (selected?.status === 'failed' && confirmRetry === selected.id && !retryBlocked) {
    return (
      <ActionConfirmation
        name={selected.name}
        action="重试"
        effects="将输入内容发给 AI 模型、发送邮件、回复聊天消息或发起 HTTP 请求"
        busy={retrying}
        close={() => setConfirmRetry(undefined)}
        confirm={() => void retry(selected)}
      />
    );
  }
  return (
    <Modal
      title={selected ? '运行详情' : '运行记录'}
      width="wide"
      close={onClose}
      footer={
        <DialogFooter>
          {selected && !target.taskId && (
            <Button variant="outline" onClick={() => setSelection(undefined)}>
              <ArrowLeft aria-hidden="true" /> 运行记录
            </Button>
          )}
          {selected?.status === 'failed' && !retryBlocked && (
            <Button
              variant="outline"
              disabled={retrying}
              onClick={() => setConfirmRetry(selected.id)}
            >
              {retrying ? <Spinner /> : <RotateCcw aria-hidden="true" />} 重试失败步骤
            </Button>
          )}
          {!selected && !target.taskId && (
            <>
              <Button variant="outline" disabled={!current} onClick={() => setPage(current - 1)}>
                上一页
              </Button>
              {more || !history.hasNextPage ? (
                <Button variant="outline" disabled={!more} onClick={() => setPage(current + 1)}>
                  下一页
                </Button>
              ) : (
                <Button
                  variant="outline"
                  disabled={history.isFetchingNextPage}
                  onClick={() => void history.fetchNextPage()}
                >
                  {history.isFetchingNextPage && <Spinner />} 加载更早记录
                </Button>
              )}
            </>
          )}
          <Button onClick={onClose}>关闭</Button>
        </DialogFooter>
      }
    >
      {selected ? (
        <div className="min-w-0 space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <RunStatus status={selected.status} />
            <span className="font-medium break-all">{selected.name}</span>
            <span className="text-xs text-muted-foreground">
              版本 {selected.revision} ·{' '}
              {selected.source === 'manual' ? '手动运行' : triggers[selected.source].title} ·{' '}
              <DateTimeText value={selected.createdAt} mode="detail" />
            </span>
          </div>
          {retryBlocked && (
            <p className="text-destructive">
              外部操作可能已执行。为防止重复发送，本次运行无法重试，请先核对实际结果。
            </p>
          )}
          <ol className="divide-y divide-border">
            {selected.steps.map((step, index) => (
              <li key={step.nodeId} className="flex flex-wrap items-center gap-2 py-3">
                <span>
                  {index + 1}. {actions[step.kind].title}
                </span>
                <RunStatus status={step.status} />
                <span className="min-w-0 flex-1 text-xs break-all text-muted-foreground">
                  {step.summary}
                </span>
                {step.taskId &&
                  (target.taskId === step.taskId ? (
                    <Badge variant="secondary">当前待办</Badge>
                  ) : (
                    <Button
                      variant="outline"
                      size="sm"
                      title={step.taskTitle ?? undefined}
                      onClick={() => {
                        onClose();
                        if (step.taskId) navigateTo(taskDetailPath(step.taskId));
                      }}
                    >
                      查看待办 <ExternalLink aria-hidden="true" />
                    </Button>
                  ))}
              </li>
            ))}
          </ol>
        </div>
      ) : history.isLoading ? (
        <div className="space-y-3">
          {Array.from({ length: 4 }, (_, i) => (
            <Skeleton key={i} className="h-8 w-full" />
          ))}
        </div>
      ) : (
        <div className="min-w-0 space-y-3">
          {!target.taskId && (
            <SegmentedControl
              label="运行结果"
              active={filter}
              select={(value) => {
                setPage(0);
                setFilter(value);
              }}
              items={[
                { value: 'all', label: '全部' },
                { value: 'succeeded', label: '成功' },
                { value: 'failed', label: '失败' },
                { value: 'waiting', label: '等待中' },
              ]}
            />
          )}
          <div className="divide-y divide-border">
            {filtered.slice(current * pageSize, end).map((run) => (
              <RunRow key={run.id} run={run} onSelect={() => setSelection(run)} />
            ))}
          </div>
          {!filtered.length && !history.isError && (
            <p className="text-sm text-muted-foreground">暂无对应的运行记录</p>
          )}
        </div>
      )}
      {history.isError && (
        <Button variant="outline" size="sm" onClick={() => void history.refetch()}>
          记录加载失败，重新加载
        </Button>
      )}
    </Modal>
  );
}
