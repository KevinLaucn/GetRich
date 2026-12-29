import { Spinner } from '@/components/ui/spinner';
import { WorkspaceDatePicker } from '@/components/common/WorkspaceDatePicker';
import { useState, type FormEvent } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import { Plus, Trash2 } from 'lucide-react';
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Skeleton } from '@/components/ui/skeleton';
import { SegmentedControl } from '@/components/common/SegmentedControl';
import { WorkspaceInput, WorkspaceTextarea } from '@/components/common/WorkspaceField';
import { DateTimeText } from '@/components/common/datetime/DateTimeText';
import {
  createCrmTaskApi,
  crmScopeKey,
  deleteCrmTaskApi,
  fetchCrmTasksApi,
  patchCrmTaskApi,
  type CrmDataProfile,
} from '@/services/crm';
import { cachePolicies, queryKeys } from '@/lib/query-client';
import type { CrmTaskDto } from '@/generated/api/types.gen';

export interface ContactTasksTabProps {
  kind: 'contact' | 'company';
  recordId: string;
  profile: CrmDataProfile;
  defaultAssignee?: string;
  initiallyCreating?: boolean;
}

export function ContactTasksTab({
  kind,
  recordId,
  profile,
  defaultAssignee,
  initiallyCreating = false,
}: ContactTasksTabProps) {
  const [statusFilter, setStatusFilter] = useState<'all' | 'pending' | 'completed'>('all');
  const [showCreate, setShowCreate] = useState(initiallyCreating);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const scope = crmScopeKey();
  const tasksQuery = useInfiniteQuery({
    queryKey: queryKeys.crm.tasks(scope, kind, recordId, statusFilter),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ signal, pageParam }) => fetchCrmTasksApi(kind, recordId, statusFilter, profile, signal, pageParam),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    staleTime: cachePolicies.crmDetail.staleTime,
    gcTime: cachePolicies.crmDetail.gcTime,
  });

  async function handleCreate(event: FormEvent) {
    event.preventDefault();
    const trimmed = title.trim();
    if (!trimmed) {
      setError('请输入任务标题');
      return;
    }
    setSubmitting(true);
    setError('');
    try {
      const dueAt = dueDate ? new Date(`${dueDate}T18:00:00`).toISOString() : undefined;
      await createCrmTaskApi(
        {
          contactId: kind === 'contact' ? recordId : undefined,
          companyId: kind === 'company' ? recordId : undefined,
          title: trimmed,
          description: description.trim() || undefined,
          assignee: defaultAssignee,
          dueAt,
        },
        profile,
      );
      setTitle('');
      setDescription('');
      setDueDate('');
      setShowCreate(false);
    } catch {
      setError('创建任务失败，请重试');
    } finally {
      setSubmitting(false);
    }
  }

  async function toggleTask(task: CrmTaskDto) {
    await patchCrmTaskApi(task.id, { completed: !task.completedAt }, profile);
  }

  async function removeTask(task: CrmTaskDto) {
    await deleteCrmTaskApi(task.id, profile);
  }

  const tasks = Array.from(new Map((tasksQuery.data?.pages.flatMap((page) => page.tasks) ?? []).map((task) => [task.id, task])).values());

  return (
    <Frame spacing="sm">
      <FrameHeader className="flex-row flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <FrameTitle>客户任务</FrameTitle>
          <SegmentedControl
            active={statusFilter}
            select={(next) => setStatusFilter(next)}
            items={[
              { value: 'all', label: '全部' },
              { value: 'pending', label: '待完成' },
              { value: 'completed', label: '已完成' },
            ]}
          />
        </div>
        <Button type="button" size="sm" onClick={() => setShowCreate((prev) => !prev)}>
          <Plus className="size-4" />
          新建任务
        </Button>
      </FrameHeader>
      <FramePanel className="flex flex-col gap-3">
        {showCreate && (
          <form
            onSubmit={handleCreate}
            className="flex flex-col gap-3 rounded-lg border border-border/70 bg-muted/20 p-3"
          >
            <div className="grid grid-cols-1 gap-3 @lg:grid-cols-[minmax(0,1fr)_11rem]">
              <WorkspaceInput
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="输入任务标题，例如：跟进打样报价…"
                aria-label="任务标题"
              />
              <WorkspaceDatePicker
                value={dueDate}
                onValueChange={setDueDate}
                aria-label="截止日期"
              />
            </div>
            <WorkspaceTextarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="补充说明（可选）"
              rows={2}
            />
            {error && <p className="text-xs text-destructive">{error}</p>}
            <div className="flex justify-end gap-2">
              <Button type="button" size="sm" variant="outline" onClick={() => setShowCreate(false)}>
                取消
              </Button>
              <Button type="submit" size="sm" disabled={submitting}>
                {submitting ? <><Spinner aria-hidden="true" />保存中…</> : '保存任务'}
              </Button>
            </div>
          </form>
        )}

        {tasksQuery.isLoading ? (
          <div className="flex flex-col gap-2">
            <Skeleton className="h-11 w-full" />
            <Skeleton className="h-11 w-full" />
          </div>
        ) : tasksQuery.isError && tasks.length === 0 ? (
          <p role="alert" className="py-6 text-center text-sm text-destructive">任务加载失败，请重试。</p>
        ) : tasks.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">暂无符合条件的任务。</p>
        ) : (
          <div className="flex flex-col gap-2">
            {tasks.map((task) => (
              <div
                key={task.id}
                className="flex items-start justify-between gap-3 rounded-lg border border-border/60 px-3 py-2.5"
              >
                <label className="flex min-w-0 flex-1 items-start gap-2.5">
                  <Checkbox
                    className="mt-0.5"
                    checked={Boolean(task.completedAt)}
                    onCheckedChange={() => void toggleTask(task)}
                  />
                  <div className="min-w-0">
                    <p
                      className={`text-sm font-medium wrap-anywhere ${
                        task.completedAt ? 'line-through text-muted-foreground' : ''
                      }`}
                    >
                      {task.title}
                    </p>
                    {task.description && (
                      <p className="mt-0.5 text-xs text-muted-foreground">{task.description}</p>
                    )}
                  </div>
                </label>
                <div className="flex shrink-0 items-center gap-2">
                  {task.dueAt && (
                    <span className="text-xs text-muted-foreground">
                      <DateTimeText value={task.dueAt} mode="compact" />
                    </span>
                  )}
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label="删除任务"
                    onClick={() => void removeTask(task)}
                  >
                    <Trash2 className="size-3.5 text-destructive" />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
        {tasksQuery.hasNextPage && (
          <Button type="button" variant="outline" size="sm" disabled={tasksQuery.isFetching} onClick={() => void tasksQuery.fetchNextPage()}>
            {tasksQuery.isFetchingNextPage ? <><Spinner aria-hidden="true" />加载中…</> : "加载更多"}
          </Button>
        )}
        {tasksQuery.isFetchNextPageError && <p role="alert" className="text-xs text-destructive">加载更多失败，请重试。</p>}
      </FramePanel>
    </Frame>
  );
}
