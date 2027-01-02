import { lazy, Suspense, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  History,
  Kanban,
  List,
  Plus,
  RefreshCw,
} from 'lucide-react';
import { notify } from '@/components/common/notifications';
import { Modal } from '@/components/common/Modal';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { SegmentedControl } from '@/components/common/SegmentedControl';
import { WorkspaceDirectory } from '@/components/common/WorkspaceDirectory';
import { normalizeDataSource } from '@/config/data-source';
import { taskDetailPath, taskIdFromLocation, workspacePaths } from '@/config/page-paths';
import { navigateTo, readLocationKey, subscribeToPath } from '@/lib/browser-navigation';
import { getMemoryCacheScope, getUiViewState, setUiViewState, subscribeCacheScope } from '@/lib/query-client';
import type {
  CreateTaskRequest,
  TaskActivityRecord,
  TaskPriority,
  TaskRecord,
  TaskStatus,
  UpdateTaskRequest,
  UpsertTaskReminderInput,
} from '@/services/tasks';
import type { RoutineRule } from '@/services/mock/routine-fixtures';
import type { RoutineRecord } from '@/generated/api/types.gen';
import { previewRoutine, saveRoutine } from '@/services/routines';
import { refreshRoutines, useRoutines } from '@/features/routines/useRoutines';
import { RoutineGallery, type LiveRoutineFilter } from '@/features/routines/RoutineGallery';
import { RoutineHistoryDialog, type HistoryTarget } from '@/features/routines/RoutineHistoryDialog';
import { RoutineEditor } from '@/features/routines/RoutineEditor';
import { RoutineList } from '@/features/routines/RoutineList';
import { RoutineRunHistory } from '@/features/routines/RoutineRunHistory';
import { useRoutinePreview } from '@/features/routines/useRoutinePreview';
import { TaskBoard } from '@/features/tasks/components/TaskBoard';
import { TaskDetailView } from '@/features/tasks/components/TaskDetailView';
import {
  TaskEditor,
  type TaskEditorInitialDraft,
} from '@/features/tasks/components/TaskEditor';
import { TaskList } from '@/features/tasks/components/TaskList';
import {
  useTaskActivities,
  useTaskDetail,
  useTaskList,
  useTaskMutations,
  useTaskSummary,
} from '@/features/tasks/hooks/useTasks';
import { isTaskDueToday, isTaskOpen } from '@/features/tasks/task-status';
import type { WorkspacePageProps } from '../WorkspacePage';

const RoutineStudio = lazy(() =>
  import('@/features/routines/studio/RoutineStudio').then(({ RoutineStudio }) => ({
    default: RoutineStudio,
  })),
);

type TaskCenterCategory = 'todos' | 'routines';
type TodoFilterKey =
  | 'all'
  | 'due_today'
  | 'open'
  | 'not_started'
  | 'in_progress'
  | 'waiting'
  | 'completed'
  | 'cancelled';
type TodoViewMode = 'list' | 'board';

// One input pause settles a search for either the list or all board columns.
const SEARCH_SETTLE_MS = 250;

interface SavedTasksUiState {
  category: TaskCenterCategory;
  todoFilter: TodoFilterKey;
  routineFilter: LiveRoutineFilter;
  viewMode: TodoViewMode;
  search: string;
}

const DEMO_TASKS_INITIAL: TaskRecord[] = [
  {
    id: 'demo-task-1',
    workspaceId: '00000000-0000-0000-0000-000000000000',
    createdBy: 'demo@getrich.local',
    assignee: 'demo@getrich.local',
    title: '跟进 Willow Co. 亚克力立牌 500 件报价',
    description: '客户要求补充含税 FOB 报价及 UV 印刷打样周期，确认后发送正式报价单。',
    status: 'in_progress',
    priority: 'high',
    actionType: 'reply_mail',
    originType: 'mail',
    customerLabel: 'Willow Co.',
    dueAt: new Date(Date.now() + 3 * 3600_000).toISOString(),
    dueHasTime: true,
    createdAt: new Date(Date.now() - 18 * 3600_000).toISOString(),
    updatedAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
    version: 1,
    links: [],
  },
  {
    id: 'demo-task-2',
    workspaceId: '00000000-0000-0000-0000-000000000000',
    createdBy: 'demo@getrich.local',
    assignee: 'demo@getrich.local',
    title: '核对 PO-2026-0418 包装箱尺寸与收货地址',
    description: '出货前最后一次核对托盘数量与客户最新仓库收货联系人。',
    status: 'waiting',
    priority: 'normal',
    actionType: 'check_order',
    originType: 'order',
    customerLabel: 'Nordic Craft Studio',
    orderRef: 'PO-2026-0418',
    dueAt: new Date(Date.now() + 28 * 3600_000).toISOString(),
    dueHasTime: false,
    createdAt: new Date(Date.now() - 30 * 3600_000).toISOString(),
    updatedAt: new Date(Date.now() - 5 * 3600_000).toISOString(),
    version: 1,
    links: [],
  },
];

function buildFilterParams(filter: TodoFilterKey, search: string) {
  const trimmed = search.trim() || undefined;
  switch (filter) {
    case 'due_today':
      return { dueToday: true, search: trimmed };
    case 'open':
      return { openOnly: true, search: trimmed };
    case 'not_started':
    case 'in_progress':
    case 'waiting':
    case 'completed':
    case 'cancelled':
      return { status: filter, search: trimmed };
    default:
      return { search: trimmed };
  }
}

export function TasksPage(props: WorkspacePageProps) {
  const memoryScope = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope, getMemoryCacheScope);
  const key = JSON.stringify([memoryScope, props.accountEmail, normalizeDataSource(props.profile?.dataSource)]);
  return <TasksWorkspace key={key} {...props} searchScope={key} />;
}

function TasksWorkspace({
  accountEmail,
  profile,
  tab,
  selectTab,
  searchScope,
}: WorkspacePageProps & { searchScope: string }) {
  const dataSourceMode = normalizeDataSource(profile?.dataSource);
  const isEmptyMode = dataSourceMode === 'empty';
  // Data-source selection is independent of transport and availability. The
  // shared API client selects the desktop bridge when running in Tauri.
  const liveMode = dataSourceMode === 'live';
  const scope = `${accountEmail}:${liveMode ? 'live' : dataSourceMode}`;
  const uiStateKey = `tasks-center:${scope}`;

  const locationKey = useSyncExternalStore(subscribeToPath, readLocationKey);
  const [pathname, searchPart = ''] = locationKey.split('?');
  const activeTaskId = taskIdFromLocation(
    pathname,
    searchPart ? `?${searchPart}` : '',
  );

  const initialUi = getUiViewState<SavedTasksUiState>(uiStateKey, {
    category: 'todos',
    todoFilter: 'all',
    routineFilter: 'all',
    viewMode: 'list',
    search: '',
  });

  const [category, setCategory] = useState<TaskCenterCategory>(
    tab === '例行任务' ? 'routines' : initialUi.category,
  );
  useEffect(() => {
    const target: TaskCenterCategory = tab === '例行任务' ? 'routines' : 'todos';
    setCategory((prev) => (prev === target ? prev : target));
  }, [tab]);
  const [todoFilter, setTodoFilter] = useState<TodoFilterKey>(
    initialUi.todoFilter,
  );
  const [routineFilter, setRoutineFilter] = useState<LiveRoutineFilter>(initialUi.routineFilter);
  const [viewMode, setViewMode] = useState<TodoViewMode>(initialUi.viewMode);
  const [search, setSearch] = useState<string>(initialUi.search);
  const [serverSearch, setServerSearch] = useState(() => initialUi.search.trim());
  const lastFinalizedSearch = useRef(initialUi.search);
  const composing = useRef(false);
  const searchTimer = useRef<number | undefined>(undefined);

  const persistUi = (patch: Partial<SavedTasksUiState>) => {
    const next: SavedTasksUiState = {
      category,
      todoFilter,
      routineFilter,
      viewMode,
      search: lastFinalizedSearch.current,
      ...patch,
    };
    setUiViewState(uiStateKey, next);
  };

  useEffect(() => () => window.clearTimeout(searchTimer.current), []);

  function changeSearch(value: string) {
    setSearch(value);
    window.clearTimeout(searchTimer.current);
    if (composing.current) return;
    lastFinalizedSearch.current = value;
    persistUi({ search: value });
    const normalized = value.trim();
    if (!normalized || !liveMode) {
      setServerSearch(normalized);
    } else if (normalized !== serverSearch) {
      searchTimer.current = window.setTimeout(() => setServerSearch(normalized), SEARCH_SETTLE_MS);
    }
  }

  // Demo/empty mode isolated in-memory tasks (never seed sample tasks in empty mode)
  const [demoTasks, setDemoTasks] = useState<TaskRecord[]>(() =>
    isEmptyMode ? [] : [...DEMO_TASKS_INITIAL],
  );
  const [demoActivities, setDemoActivities] = useState<
    Record<string, TaskActivityRecord[]>
  >({});

  // Task Editor modal
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingTask, setEditingTask] = useState<TaskRecord | null>(null);
  const [initialDraft, setInitialDraft] =
    useState<TaskEditorInitialDraft | null>(null);

  const liveRoutines = useRoutines(liveMode);
  const cacheScope = getMemoryCacheScope();
  const routines = useRoutinePreview(liveMode || isEmptyMode);
  const routineCounts = liveMode ? liveRoutines.counts : routines.counts;
  const [historyTarget, setHistoryTarget] = useState<HistoryTarget>();
  const [studio, setStudio] = useState<{ creating: boolean; rule?: RoutineRecord }>();
  const openStudio = (rule?: RoutineRecord) => setStudio({ creating: !rule, rule });
  const [showRunHistory, setShowRunHistory] = useState(false);
  const [routineEditorOpen, setRoutineEditorOpen] = useState(false);
  const [editingRule, setEditingRule] = useState<RoutineRule | null>(null);

  // Live queries
  const summaryQuery = useTaskSummary(scope, liveMode);
  const listParams = useMemo(
    () => buildFilterParams(todoFilter, serverSearch),
    [todoFilter, serverSearch],
  );
  const listQuery = useTaskList(
    searchScope,
    listParams,
    liveMode && category === 'todos' && viewMode === 'list' && !activeTaskId,
  );
  const detailQuery = useTaskDetail(
    scope,
    activeTaskId,
    liveMode && Boolean(activeTaskId),
  );
  const activitiesQuery = useTaskActivities(
    scope,
    activeTaskId,
    liveMode && Boolean(activeTaskId),
  );
  const mutations = useTaskMutations();

  // Compute demo filter counts & filtered list when not in liveMode
  const demoSummary = useMemo(() => {
    const total = demoTasks.length;
    const openCount = demoTasks.filter((t) => isTaskOpen(t.status)).length;
    const dueTodayCount = demoTasks.filter((t) =>
      isTaskDueToday(t.dueAt, t.status),
    ).length;
    return {
      total,
      openCount,
      dueTodayCount,
      notStartedCount: demoTasks.filter((t) => t.status === 'not_started')
        .length,
      inProgressCount: demoTasks.filter((t) => t.status === 'in_progress')
        .length,
      waitingCount: demoTasks.filter((t) => t.status === 'waiting').length,
      completedCount: demoTasks.filter((t) => t.status === 'completed').length,
      cancelledCount: demoTasks.filter((t) => t.status === 'cancelled').length,
    };
  }, [demoTasks]);

  const filteredDemoTasks = useMemo(() => {
    const q = search.trim().toLowerCase();
    return demoTasks.filter((t) => {
      if (todoFilter === 'open' && !isTaskOpen(t.status)) return false;
      if (todoFilter === 'due_today' && !isTaskDueToday(t.dueAt, t.status))
        return false;
      if (
        ['not_started', 'in_progress', 'waiting', 'completed', 'cancelled'].includes(
          todoFilter,
        ) &&
        t.status !== todoFilter
      ) {
        return false;
      }
      if (!q) return true;
      return (
        t.title.toLowerCase().includes(q) ||
        (t.customerLabel ?? '').toLowerCase().includes(q) ||
        (t.assignee ?? '').toLowerCase().includes(q) ||
        (t.orderRef ?? '').toLowerCase().includes(q)
      );
    });
  }, [demoTasks, todoFilter, search]);

  const liveTasks = useMemo(
    () => listQuery.data?.pages.flatMap((p) => p.items) ?? [],
    [listQuery.data],
  );
  const visibleTasks = liveMode ? liveTasks : filteredDemoTasks;

  const counts = liveMode ? summaryQuery.data : demoSummary;

  const handleOpenTask = (task: TaskRecord) => {
    navigateTo(taskDetailPath(task.id));
  };

  const handleBackToList = () => {
    navigateTo(workspacePaths.tasks);
  };

  const handleCreateTask = async (payload: CreateTaskRequest) => {
    if (!liveMode) {
      const now = new Date().toISOString();
      const created: TaskRecord = {
        id: `demo-task-${Date.now()}`,
        workspaceId: '00000000-0000-0000-0000-000000000000',
        createdBy: accountEmail || 'demo@getrich.local',
        assignee: payload.assignee ?? accountEmail ?? 'demo@getrich.local',
        title: payload.title,
        description: payload.description ?? null,
        status: payload.status ?? 'not_started',
        priority: payload.priority ?? 'normal',
        actionType: payload.actionType ?? 'internal',
        originType: payload.originType ?? 'manual',
        customerLabel: payload.customerLabel ?? null,
        orderRef: payload.orderRef ?? null,
        dueAt: payload.dueAt ?? null,
        dueHasTime: payload.dueHasTime ?? false,
        createdAt: now,
        updatedAt: now,
        version: 1,
        links: [],
      };
      setDemoTasks((prev) => [created, ...prev]);
      notify.success({ title: '已创建示例待办' });
      return created;
    }

    const created = await mutations.createMutation.mutateAsync(payload);
    notify.success({ title: '待办已创建' });
    return created;
  };

  const handleUpdateTask = async (
    taskId: string,
    payload: UpdateTaskRequest,
    reminder?: UpsertTaskReminderInput | null,
  ) => {
    if (!liveMode) {
      setDemoTasks((prev) =>
        prev.map((item) =>
          item.id === taskId
            ? {
                ...item,
                title: payload.title ?? item.title,
                description:
                  payload.description !== undefined
                    ? payload.description
                    : item.description,
                status: payload.status ?? item.status,
                priority: payload.priority ?? item.priority,
                actionType: payload.actionType ?? item.actionType,
                assignee:
                  payload.assignee !== undefined
                    ? payload.assignee
                    : item.assignee,
                customerLabel:
                  payload.customerLabel !== undefined
                    ? payload.customerLabel
                    : item.customerLabel,
                orderRef:
                  payload.orderRef !== undefined
                    ? payload.orderRef
                    : item.orderRef,
                dueAt:
                  payload.dueAt !== undefined ? payload.dueAt : item.dueAt,
                dueHasTime: payload.dueHasTime ?? item.dueHasTime,
                version: item.version + 1,
                updatedAt: new Date().toISOString(),
              }
            : item,
        ),
      );
      notify.success({ title: '已更新示例待办' });
      return;
    }

    const updated = await mutations.updateMutation.mutateAsync({
      taskId,
      body: payload,
    });
    notify.success({ title: '待办已保存' });
    return updated;
  };

  const handleStatusChange = async (
    task: TaskRecord,
    nextStatus: TaskStatus,
  ) => {
    if (task.status === nextStatus) return;
    if (!liveMode) {
      setDemoTasks((prev) =>
        prev.map((item) =>
          item.id === task.id
            ? {
                ...item,
                status: nextStatus,
                version: item.version + 1,
                updatedAt: new Date().toISOString(),
              }
            : item,
        ),
      );
      notify.success({ title: nextStatus === 'completed' ? '已完成' : '状态已更新' });
      return;
    }
    try {
      await mutations.statusMutation.mutateAsync({
        taskId: task.id,
        body: { expectedVersion: task.version, status: nextStatus },
      });
      notify.success({ title: nextStatus === 'completed'
          ? '待办已完成'
          : nextStatus === 'cancelled'
            ? '待办已取消'
            : '状态已更新' });
    } catch (err) {
      notify.error({ title: err instanceof Error ? err.message : '更新状态失败，请刷新重试' });
      throw err;
    }
  };

  // Independent Detail Route: /app/tasks?task={taskId}
  if (activeTaskId) {
    const activeTask = liveMode
      ? detailQuery.data
      : demoTasks.find((t) => t.id === activeTaskId);

    if (liveMode && detailQuery.isLoading) {
      return (
        <div className="mx-auto max-w-6xl space-y-4 p-6">
          <Skeleton className="h-8 w-64" />
          <Skeleton className="h-48 w-full rounded-xl" />
        </div>
      );
    }

    if (!activeTask) {
      return (
        <div className="flex min-h-[360px] flex-col items-center justify-center gap-3 p-8 text-center">
          <AlertCircle className="size-9 text-muted-foreground" aria-hidden="true" />
          <div className="space-y-1">
            <h1 className="text-base font-semibold">无法访问该待办</h1>
            <p className="text-xs text-muted-foreground">
              {liveMode && detailQuery.isError
                ? (detailQuery.error as Error)?.message || '任务不存在或无权访问'
                : '该待办可能已被移除或不在当前账号下。'}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" size="sm" onClick={handleBackToList}>
              <ArrowLeft className="mr-1.5 size-3.5" aria-hidden="true" />
              返回任务列表
            </Button>
            {liveMode && detailQuery.isError ? (
              <Button
                type="button"
                size="sm"
                onClick={() => void detailQuery.refetch()}
              >
                <RefreshCw className="mr-1.5 size-3.5" aria-hidden="true" />
                重试
              </Button>
            ) : null}
          </div>
        </div>
      );
    }

    const activeActivities = liveMode
      ? (activitiesQuery.data?.pages.flatMap((p) => p.items) ?? [])
      : (demoActivities[activeTask.id] ?? []);

    return (
      <>
        <TaskDetailView
          task={activeTask}
          onOpenRoutine={liveMode ? () => setHistoryTarget({ taskId: activeTask.id }) : undefined}
          activities={activeActivities}
          activitiesHasMore={Boolean(liveMode && activitiesQuery.hasNextPage)}
          activitiesLoadingMore={Boolean(activitiesQuery.isFetchingNextPage)}
          busy={
            mutations.updateMutation.isPending ||
            mutations.statusMutation.isPending ||
            mutations.upsertReminderMutation.isPending
          }
          onBack={handleBackToList}
          onEdit={() => {
            setEditingTask(activeTask);
            setInitialDraft(null);
            setEditorOpen(true);
          }}
          onStatusChange={(next) => handleStatusChange(activeTask, next)}
          onPriorityChange={async (nextPriority: TaskPriority) => {
            await handleUpdateTask(activeTask.id, {
              expectedVersion: activeTask.version,
              priority: nextPriority,
            });
          }}
          onReminderSave={async (input) => {
            if (!liveMode) {
              notify.success({ title: '示例模式已记录提醒配置' });
              return;
            }
            if (input.preset === 'none') {
              await mutations.deleteReminderMutation.mutateAsync(activeTask.id);
              notify.success({ title: '已关闭提醒' });
            } else {
              await mutations.upsertReminderMutation.mutateAsync({
                taskId: activeTask.id,
                body: input,
              });
              notify.success({ title: '提醒设置已保存' });
            }
          }}
          onAddNote={async (content) => {
            if (!liveMode) {
              const entry: TaskActivityRecord = {
                id: `demo-act-${Date.now()}`,
                taskId: activeTask.id,
                actorSubject: accountEmail || 'demo@getrich.local',
                activityType: 'note_added',
                summary: content,
                createdAt: new Date().toISOString(),
              };
              setDemoActivities((prev) => ({
                ...prev,
                [activeTask.id]: [entry, ...(prev[activeTask.id] ?? [])],
              }));
              notify.success({ title: '已添加处理记录' });
              return;
            }
            await mutations.noteMutation.mutateAsync({
              taskId: activeTask.id,
              body: { content },
            });
            notify.success({ title: '已添加处理记录' });
          }}
          onLoadMoreActivities={() => void activitiesQuery.fetchNextPage()}
        />

        {liveMode && historyTarget?.taskId === activeTaskId && (
          <RoutineHistoryDialog
            target={historyTarget}
            onClose={() => setHistoryTarget(undefined)}
          />
        )}

        <TaskEditor
          open={editorOpen}
          onOpenChange={setEditorOpen}
          task={editingTask}
          initialDraft={initialDraft}
          defaultAssignee={accountEmail}
          saving={
            mutations.createMutation.isPending ||
            mutations.updateMutation.isPending
          }
          onSubmitCreate={handleCreateTask}
          onSubmitUpdate={handleUpdateTask}
        />
      </>
    );
  }

  const editor = liveMode && category === 'routines' && studio && (
    <Suspense
      fallback={
        studio.creating ? (
          <Modal title="新建例行任务" width="wide" close={() => setStudio(undefined)}>
            <Skeleton className="h-5 w-1/2" />
            <div className="mt-4 grid gap-2 sm:grid-cols-2">
              {[1, 2, 3].map((key) => (
                <Skeleton key={key} className="h-16" />
              ))}
            </div>
          </Modal>
        ) : (
          <Skeleton className="h-full w-full" />
        )
      }
    >
      <div
        className={
          studio.creating
            ? 'contents'
            : 'workspace-pane-inset flex h-full min-h-0 min-w-0 flex-1 flex-col'
        }
      >
        <RoutineStudio
          rule={studio.rule}
          onEnter={() => setStudio({ creating: false })}
          onClose={() => setStudio(undefined)}
          onPreview={previewRoutine}
          onSave={async (name, definition, publish) => {
            if (cacheScope !== getMemoryCacheScope()) return;
            const saved = await saveRoutine({
              id: studio.rule?.id,
              revision: studio.rule?.revision,
              name,
              definition,
              publish,
            });
            if (cacheScope !== getMemoryCacheScope()) return;
            void refreshRoutines(cacheScope);
            setStudio(undefined);
            setRoutineFilter('all');
            changeSearch('');
            persistUi({ routineFilter: 'all', search: '' });
            notify.success({
              title: !publish
                ? '已保存草稿'
                : saved.publishedTrigger?.kind === 'webhook' && !saved.hasKey
                  ? '已发布，请点击钥匙图标配置 Webhook'
                  : '例行任务已发布',
            });
          }}
        />
      </div>
    </Suspense>
  );

  const visibleRoutineRules = routines.rules.filter((r) => {
    if (routineFilter === 'enabled' && !r.autoRunEnabled) return false;
    if (routineFilter === 'disabled' && r.autoRunEnabled) return false;
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return (
      r.name.toLowerCase().includes(q) ||
      r.triggerSummary.toLowerCase().includes(q) ||
      r.actionSummary.toLowerCase().includes(q)
    );
  });

  const channelItems =
    category === 'todos'
      ? [
          { id: 'all' as TodoFilterKey, name: '全部待办', count: counts?.total ?? 0 },
          { id: 'due_today' as TodoFilterKey, name: '今天到期', count: counts?.dueTodayCount ?? 0 },
          { id: 'open' as TodoFilterKey, name: '未完成', count: counts?.openCount ?? 0 },
          { id: 'not_started' as TodoFilterKey, name: '未开始', count: counts?.notStartedCount ?? 0 },
          { id: 'in_progress' as TodoFilterKey, name: '进行中', count: counts?.inProgressCount ?? 0 },
          { id: 'waiting' as TodoFilterKey, name: '待确认', count: counts?.waitingCount ?? 0 },
          { id: 'completed' as TodoFilterKey, name: '已完成', count: counts?.completedCount ?? 0 },
          { id: 'cancelled' as TodoFilterKey, name: '已取消', count: counts?.cancelledCount ?? 0 },
        ]
      : [
          { id: 'all', name: '全部例行任务', count: routineCounts.all },
          { id: 'enabled', name: '已启用', count: routineCounts.enabled },
          { id: 'disabled', name: '已暂停', count: routineCounts.disabled },
          ...(liveMode ? [{ id: 'draft', name: '草稿', count: liveRoutines.counts.draft }] : []),
        ];

  const mainTitle =
    category === 'todos'
      ? '待办'
      : showRunHistory
        ? '例行任务 · 运行记录'
        : '例行任务';

  const resultText =
    category === 'todos'
      ? `${counts?.total ?? visibleTasks.length} 项任务 · ${counts?.openCount ?? 0} 项未完成`
      : `${routineCounts.all} 项任务 · ${routineCounts.enabled} 项已启用`;

  const directory = (
    <>
      <WorkspaceDirectory
        sidebarLabel="任务导航"
        mainLabel="任务工作区"
        searchLabel="搜索任务"
        searchPlaceholder={
          category === 'todos' ? '搜索标题、客户、负责人或订单号…' : '搜索名称、来源或动作…'
        }
        query={search}
        onQueryChange={changeSearch}
        searchComposition={{
          onCompositionStart: () => {
            composing.current = true;
            window.clearTimeout(searchTimer.current);
          },
          onCompositionEnd: (event) => {
            composing.current = false;
            changeSearch(event.currentTarget.value);
          },
        }}
        categoryLabel="任务分类"
        categories={[
          { id: 'todos', name: '待办', count: counts?.openCount ?? 0 },
          { id: 'routines', name: '例行任务', count: routineCounts.all },
        ]}
        category={category}
        onCategoryChange={(nextCat) => {
          setCategory(nextCat);
          setShowRunHistory(false);
          selectTab(nextCat === 'routines' ? '例行任务' : '待办');
          persistUi({ category: nextCat });
        }}
        channelLabel={category === 'todos' ? '待办筛选' : '运行状态'}
        channels={channelItems as never}
        channel={(category === 'todos' ? todoFilter : routineFilter) as never}
        onChannelChange={(nextKey) => {
          if (category === 'todos') {
            const k = nextKey as TodoFilterKey;
            setTodoFilter(k);
            persistUi({ todoFilter: k });
          } else {
            const k = nextKey as LiveRoutineFilter;
            setRoutineFilter(k);
            setShowRunHistory(false);
            persistUi({ routineFilter: k });
          }
        }}
        title={mainTitle}
        resultText={resultText}
        headerAction={
          liveMode &&
          category === 'routines' && (
            <div className="flex items-center gap-1 md:hidden">
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label="查看运行记录"
                onClick={() => setHistoryTarget({})}
              >
                <History aria-hidden="true" />
              </Button>
              <Button size="icon-sm" aria-label="添加例行任务" onClick={() => openStudio()}>
                <Plus aria-hidden="true" />
              </Button>
            </div>
          )
        }
        filtered={Boolean(
          search.trim() ||
            (category === 'todos' ? todoFilter !== 'all' : routineFilter !== 'all'),
        )}
        onClear={() => {
          composing.current = false;
          changeSearch('');
          if (category === 'todos') {
            setTodoFilter('all');
            persistUi({ search: '', todoFilter: 'all' });
          } else {
            setRoutineFilter('all');
            persistUi({ search: '', routineFilter: 'all' });
          }
        }}
        sidebarAction={
          category === 'todos' ? (
            <div className="flex flex-wrap items-center gap-2">
              <SegmentedControl
                label="视图模式"
                active={viewMode}
                select={(v) => {
                  const mode = v as TodoViewMode;
                  setViewMode(mode);
                  persistUi({ viewMode: mode });
                }}
                items={[
                  {
                    value: 'list',
                    label: (
                      <span className="inline-flex items-center gap-1">
                        <List className="size-3.5" aria-hidden="true" />
                        列表
                      </span>
                    ),
                  },
                  {
                    value: 'board',
                    label: (
                      <span className="inline-flex items-center gap-1">
                        <Kanban className="size-3.5" aria-hidden="true" />
                        看板
                      </span>
                    ),
                  },
                ]}
              />
              <Button
                type="button"
                size="sm"
                onClick={() => {
                  setEditingTask(null);
                  setInitialDraft(null);
                  setEditorOpen(true);
                }}
              >
                <Plus className="mr-1.5 size-3.5" aria-hidden="true" />
                新建待办
              </Button>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => (liveMode ? setHistoryTarget({}) : setShowRunHistory((v) => !v))}
              >
                <History className="mr-1.5 size-3.5" aria-hidden="true" />
                {showRunHistory ? '规则列表' : '运行记录'}
              </Button>
              <Button
                type="button"
                size="sm"
                onClick={() => {
                  if (liveMode) {
                    openStudio();
                    return;
                  }
                  setEditingRule(null);
                  setRoutineEditorOpen(true);
                }}
              >
                <Plus className="mr-1.5 size-3.5" aria-hidden="true" />
                新建例行任务
              </Button>
            </div>
          )
        }
      >
        {category === 'todos' ? (
          viewMode === 'list' ? (
            <TaskList
              tasks={visibleTasks}
              loading={liveMode && listQuery.isLoading}
              error={
                liveMode && listQuery.isError
                  ? ((listQuery.error as Error)?.message ?? '加载失败')
                  : null
              }
              hasMore={Boolean(liveMode && listQuery.hasNextPage && !listQuery.isPlaceholderData)}
              loadingMore={Boolean(listQuery.isFetchingNextPage)}
              refreshing={liveMode && listQuery.isFetching && !listQuery.isLoading && !listQuery.isFetchingNextPage}
              filtered={Boolean(search.trim() || todoFilter !== 'all')}
              onRetry={() => void listQuery.refetch()}
              onLoadMore={() => void listQuery.fetchNextPage()}
              onOpenTask={handleOpenTask}
              onToggleComplete={(task) =>
                void handleStatusChange(
                  task,
                  task.status === 'completed' ? 'not_started' : 'completed',
                )
              }
              onStatusChange={(task, next) => void handleStatusChange(task, next)}
              onCreateNew={() => {
                setEditingTask(null);
                setInitialDraft(null);
                setEditorOpen(true);
              }}
            />
          ) : (
            <TaskBoard
              scope={searchScope}
              search={liveMode ? serverSearch : search.trim()}
              dueToday={todoFilter === 'due_today'}
              summary={summaryQuery.data}
              enabled={liveMode}
              demoTasks={liveMode ? undefined : filteredDemoTasks}
              onOpenTask={handleOpenTask}
              onQuickCreate={(colStatus) => {
                setEditingTask(null);
                setInitialDraft({ status: colStatus });
                setEditorOpen(true);
              }}
              onStatusChange={handleStatusChange}
            />
          )
        ) : liveMode ? (
          <RoutineGallery
            routines={liveRoutines}
            filter={routineFilter}
            search={search}
            onEdit={openStudio}
            onHistory={setHistoryTarget}
            onClear={() => {
              changeSearch('');
              setRoutineFilter('all');
              persistUi({ search: '', routineFilter: 'all' });
            }}
          />
        ) : showRunHistory ? (
          <RoutineRunHistory runs={routines.runs} onBack={() => setShowRunHistory(false)} />
        ) : (
          <RoutineList
            rules={visibleRoutineRules}
            onToggleAutoRun={(id, enabled) => {
              routines.toggleAutoRun(id, enabled);
              notify.success({ title: enabled ? '已开启模拟自动运行' : '已关闭模拟自动运行' });
            }}
            onRunNow={(id) => {
              const rec = routines.runRuleNow(id);
              if (rec) {
                notify.success({ title: '已完成一次模拟立即运行（可在运行记录查看）' });
              }
            }}
            onEdit={(rule) => {
              setEditingRule(rule);
              setRoutineEditorOpen(true);
            }}
          />
        )}
      </WorkspaceDirectory>

      <TaskEditor
        open={editorOpen}
        onOpenChange={setEditorOpen}
        task={editingTask}
        initialDraft={initialDraft}
        defaultAssignee={accountEmail}
        saving={
          mutations.createMutation.isPending || mutations.updateMutation.isPending
        }
        onSubmitCreate={handleCreateTask}
        onSubmitUpdate={handleUpdateTask}
      />

      {liveMode && historyTarget && !historyTarget.taskId && (
        <RoutineHistoryDialog target={historyTarget} onClose={() => setHistoryTarget(undefined)} />
      )}
      {!liveMode && (
        <RoutineEditor
          open={routineEditorOpen}
          onOpenChange={setRoutineEditorOpen}
          rule={editingRule}
          onSave={(draft, editingId) => {
            routines.saveRule(draft, editingId);
            notify.success({
              title: editingId ? '例行规则已更新（模拟）' : '例行规则已创建（模拟）',
            });
          }}
        />
      )}
    </>
  );

  return (
    <>
      {editor}
      {(!editor || studio?.creating) && directory}
    </>
  );
}
