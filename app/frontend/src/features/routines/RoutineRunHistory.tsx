import { useMemo, useState } from 'react';
import { ArrowLeft, Eye } from 'lucide-react';
import { Badge } from '@/components/reui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { DateTimeText } from '@/components/common/datetime';
import { SegmentedControl } from '@/components/common/SegmentedControl';
import { WorkspaceDialogContent } from '@/components/common/WorkspaceDialogContent';
import type {
  RoutineRunOutcome,
  RoutineRunRecord,
  RoutineRunTriggerMode,
  SimulatedTaskPreview,
} from '@/services/mock/routine-fixtures';
import { TASK_ACTION_TYPE_META, TASK_PRIORITY_META } from '@/services/tasks';

type RunFilterMode = 'all' | RoutineRunTriggerMode;

const TRIGGER_LABELS: Record<RoutineRunTriggerMode, string> = {
  manual: '手动',
  event: '事件',
  schedule: '定时',
};

const OUTCOME_META: Record<
  RoutineRunOutcome,
  { label: string; variant: 'default' | 'secondary' | 'destructive' | 'outline' }
> = {
  succeeded: { label: '模拟成功', variant: 'default' },
  failed: { label: '模拟失败', variant: 'destructive' },
  skipped: { label: '条件不满足', variant: 'secondary' },
  no_task: { label: '未生成待办', variant: 'outline' },
};

export function RoutineRunHistory({
  runs,
  onBack,
}: {
  runs: RoutineRunRecord[];
  onBack: () => void;
}) {
  const [filter, setFilter] = useState<RunFilterMode>('all');
  const [previewTask, setPreviewTask] = useState<SimulatedTaskPreview | null>(
    null,
  );

  const visibleRuns = useMemo(
    () =>
      filter === 'all'
        ? runs
        : runs.filter((item) => item.triggerMode === filter),
    [runs, filter],
  );

  return (
    <div className="flex flex-col">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3">
        <div className="flex items-center gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={onBack}>
            <ArrowLeft className="mr-1 size-4" aria-hidden="true" />
            返回例行任务
          </Button>
          <span className="text-sm font-medium">模拟运行记录</span>
        </div>

        <SegmentedControl
          label="触发方式筛选"
          active={filter}
          select={(v: string) => setFilter(v as RunFilterMode)}
          items={[
            { value: 'all', label: '全部' },
            { value: 'manual', label: '手动' },
            { value: 'event', label: '事件' },
            { value: 'schedule', label: '定时' },
          ]}
        />
      </div>

      <div className="border-b border-border bg-muted/30 px-4 py-2 text-xs text-muted-foreground">
        例行任务目前仅供配置预览，暂未启用实际自动执行。以下记录与待办预览均保存在本地内存中。
      </div>

      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-sm">
          <thead>
            <tr className="border-b border-border bg-muted/20 text-left text-xs font-medium text-muted-foreground">
              <th className="px-4 py-2.5">规则名称</th>
              <th className="w-24 px-3 py-2.5">触发方式</th>
              <th className="w-36 px-3 py-2.5">运行时间</th>
              <th className="w-28 px-3 py-2.5">执行结果</th>
              <th className="px-4 py-2.5">模拟生成待办</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {visibleRuns.map((run) => {
              const outcomeMeta = OUTCOME_META[run.outcome];
              return (
                <tr key={run.id} className="hover:bg-muted/30">
                  <td className="px-4 py-2.5">
                    <div className="font-medium text-foreground">
                      {run.ruleName}
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {run.resultSummary}
                    </p>
                  </td>
                  <td className="px-3 py-2.5 text-xs text-muted-foreground">
                    {TRIGGER_LABELS[run.triggerMode]}
                  </td>
                  <td className="px-3 py-2.5 text-xs text-muted-foreground">
                    <DateTimeText value={run.ranAt} mode="compact" />
                  </td>
                  <td className="px-3 py-2.5">
                    <Badge variant={outcomeMeta.variant}>
                      {outcomeMeta.label}
                    </Badge>
                  </td>
                  <td className="px-4 py-2.5">
                    {run.simulatedTask ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        onClick={() => setPreviewTask(run.simulatedTask ?? null)}
                      >
                        <Eye className="mr-1 size-3" aria-hidden="true" />
                        查看模拟待办
                      </Button>
                    ) : (
                      <span className="text-xs text-muted-foreground">
                        未生成待办
                      </span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <Dialog
        open={Boolean(previewTask)}
        onOpenChange={(open: boolean) => {
          if (!open) setPreviewTask(null);
        }}
      >
        <WorkspaceDialogContent>
          <DialogHeader>
            <DialogTitle>{previewTask?.title}</DialogTitle>
            <DialogDescription>
              模拟待办详情预览（隔离演示数据，未写入正式待办库）
            </DialogDescription>
          </DialogHeader>
          {previewTask ? (
            <div className="space-y-2.5 text-sm">
              <div className="flex flex-wrap gap-2 text-xs text-muted-foreground">
                <span>客户：{previewTask.customerLabel}</span>
                <span>·</span>
                <span>
                  处理方式：{TASK_ACTION_TYPE_META[previewTask.actionType].label}
                </span>
                <span>·</span>
                <span>
                  优先级：{TASK_PRIORITY_META[previewTask.priority].label}
                </span>
                <span>·</span>
                <span>建议完成：{previewTask.dueHint}</span>
              </div>
              <p className="rounded-lg border border-border bg-muted/30 p-3 text-sm leading-relaxed">
                {previewTask.description}
              </p>
            </div>
          ) : null}
        </WorkspaceDialogContent>
      </Dialog>
    </div>
  );
}
