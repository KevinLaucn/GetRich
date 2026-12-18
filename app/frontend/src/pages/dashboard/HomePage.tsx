import { lazy, Suspense, useMemo, useState } from 'react';
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  BadgeCheck,
  CircleHelp,
  FileClock,
  FileText,
  Instagram,
  Mail,
  MessageCircle,
  Phone,
  ShoppingBag,
  TrendingUp,
  UserPlus,
  UsersRound,
  type LucideIcon,
} from 'lucide-react';
import type { LocalProfile, WorkspaceRecord } from '@/app/App';
import { Badge } from '@/components/reui/badge';
import { IconTile } from '@/components/reui/icon-tile';
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame';
import { SegmentedControl } from '@/components/common/SegmentedControl';
import { Button } from '@/components/ui/button';
import { Empty, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import { Item, ItemActions, ItemContent, ItemGroup, ItemTitle } from '@/components/ui/item';
import { Progress } from '@/components/ui/progress';
import { Skeleton } from '@/components/ui/skeleton';
import { Checkbox } from '@/components/ui/checkbox';
import { DateTimeText } from '@/components/common/datetime';
import { usesEmptyData, usesLiveData } from '@/config/data-source';
import { taskDetailPath, workspacePaths } from '@/config/page-paths';
import { navigateTo } from '@/lib/browser-navigation';
import { usesLocalAccountApi } from '@/services/auth/account-session';
import { useTaskMutations, useTaskSummary } from '@/features/tasks/hooks/useTasks';
import { isTaskOverdue, toDueValueForDateTimeText } from '@/features/tasks/task-status';
import { dashboardWorkspace, HOME_RANGES } from '@/services/dashboard';
import { DashboardLayoutSheet } from './components/DashboardLayoutSheet';
import { OrderOverview, type OrderSummary } from './components/OrderOverview';
import type { TrendPoint } from './components/SalesTrend';
import { formatShare, formatUsd } from './components/order-overview-format';
import { dashboardModules, normalizeDashboardModules } from './dashboard-layout';

interface MetricValue {
  current: number;
  previous: number;
}

interface DashboardTask {
  title: string;
  due: string;
  offset: number;
}

type DashboardRow = readonly [string, number | string];

interface DashboardData {
  metrics: Record<string, MetricValue | undefined> & { sales: MetricValue };
  orders: OrderSummary;
  trend: readonly TrendPoint[];
  tasks: readonly DashboardTask[];
  sections: Record<string, readonly DashboardRow[]>;
  backlogs: Record<string, number>;
}

export interface HomePageProps {
  profile: LocalProfile;
  updateProfile: (patch: Partial<LocalProfile>) => boolean;
  go: (requestedPage: string, record?: WorkspaceRecord | null) => void;
}

const SalesTrend = lazy(() => import('./components/SalesTrend'));
const count = new Intl.NumberFormat('zh-CN').format;
const metricIcons: Record<string, readonly [LucideIcon, string]> = {
  sales: [TrendingUp, 'text-success-foreground'],
  orders: [ShoppingBag, 'text-info-foreground'],
  inquiries: [CircleHelp, 'text-warning-foreground'],
  newCustomers: [UserPlus, 'text-(--color-chart-context)'],
};
const rowIcons: Record<string, Record<string, LucideIcon>> = {
  quotes: { 待报价: FileText, 跟进中: FileClock, 本周已成交: BadgeCheck },
  messages: { 邮件: Mail, 网站聊天: MessageCircle, Instagram, WhatsApp: Phone },
  customers: { 潜在客户: UserPlus, 老客户: UsersRound },
};
const summaryLabels: Record<string, string> = {
  quotes: '待处理询价',
  messages: '待我回复',
  customers: '客户总数',
};

function PeriodBadge({ current, previous }: MetricValue) {
  if (current === previous) return <Badge variant="outline">持平</Badge>;
  if (!previous) return <Badge variant="outline">新增</Badge>;
  const delta = (current - previous) / previous;
  const Icon = delta > 0 ? ArrowUp : ArrowDown;
  return (
    <Badge variant={delta > 0 ? 'success-light' : 'trend-down'}>
      <Icon aria-hidden="true" />
      {delta > 0 ? '+' : '−'}
      {formatShare(Math.abs(delta))}
    </Badge>
  );
}

function ModuleEmpty({ title }: { title: string }) {
  return (
    <Empty className="p-2">
      <EmptyHeader>
        <EmptyTitle>{title}</EmptyTitle>
      </EmptyHeader>
    </Empty>
  );
}

function Metric({ name, metric }: { name: string; metric: MetricValue }) {
  const format = name === 'sales' ? formatUsd : count;
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <strong className="text-2xl tabular-nums">{format(metric.current)}</strong>
        <PeriodBadge {...metric} />
      </div>
      <span className="text-xs tabular-nums text-muted-foreground">
        上一同期 {format(metric.previous)}
      </span>
    </>
  );
}

function DashboardRows({
  moduleId,
  rows,
  total,
}: {
  moduleId: string;
  rows: readonly DashboardRow[];
  total: number;
}) {
  const label = summaryLabels[moduleId];
  return (
    <div className="grid gap-2">
      {label && (
        <div className="grid gap-1">
          <span className="text-xs text-muted-foreground">{label}</span>
          <strong className="text-2xl tabular-nums">{count(total)}</strong>
        </div>
      )}
      {moduleId === 'customers' && (
        <Progress
          value={total ? (100 * Number(rows[0][1])) / total : 0}
          aria-label="潜在客户占比"
        />
      )}
      <dl className="grid divide-y divide-border">
        {rows.map(([key, value]) => {
          const Icon = rowIcons[moduleId]?.[key];
          return (
            <div key={key} className="flex items-center justify-between gap-2 py-2 text-sm">
              <dt className="flex min-w-0 items-center gap-2 text-muted-foreground">
                {Icon && (
                  <Icon
                    className="size-4 shrink-0 text-(--color-chart-context)"
                    aria-hidden="true"
                  />
                )}
                {key}
              </dt>
              <dd className="text-end font-medium tabular-nums">
                {typeof value === 'number' ? count(value) : value}
              </dd>
            </div>
          );
        })}
      </dl>
    </div>
  );
}

function LiveDashboardTasks({ scope }: { scope: string }) {
  const summaryQuery = useTaskSummary(scope, true);
  const { statusMutation } = useTaskMutations();
  const tasks = summaryQuery.data?.homeTasks ?? [];

  if (summaryQuery.isLoading && !summaryQuery.data) {
    return (
      <div className="space-y-2">
        <Skeleton className="h-9 w-full" />
        <Skeleton className="h-9 w-full" />
      </div>
    );
  }

  if (tasks.length === 0) {
    return <ModuleEmpty title="暂无待办" />;
  }

  return (
    <>
      <ItemGroup id="dashboard-task-list">
        {tasks.slice(0, 6).map((task) => {
          const overdue = isTaskOverdue(task.dueAt, task.dueHasTime, task.status);
          const dueDisplay = toDueValueForDateTimeText(task.dueAt, task.dueHasTime);
          return (
            <Item
              key={task.id}
              role="listitem"
              size="xs"
              variant="outline"
              className="cursor-pointer"
              onClick={() => navigateTo(taskDetailPath(task.id))}
            >
              <div
                className="flex items-center pr-1"
                onClick={(e) => e.stopPropagation()}
              >
                <Checkbox
                  checked={task.status === 'completed'}
                  aria-label={`完成待办：${task.title}`}
                  onCheckedChange={() =>
                    void statusMutation.mutateAsync({
                      taskId: task.id,
                      body: { expectedVersion: task.version, status: 'completed' },
                    })
                  }
                />
              </div>
              <ItemContent>
                <ItemTitle>{task.title}</ItemTitle>
              </ItemContent>
              <ItemActions>
                {dueDisplay ? (
                  <Badge variant={overdue ? 'destructive-light' : 'outline'}>
                    <DateTimeText value={dueDisplay} mode="compact" />
                  </Badge>
                ) : null}
              </ItemActions>
            </Item>
          );
        })}
      </ItemGroup>
      <Button
        className="self-start"
        size="sm"
        variant="ghost"
        onClick={() => navigateTo(workspacePaths.tasks)}
      >
        查看全部任务{' '}
        <ArrowRight aria-hidden="true" data-icon="inline-end" />
      </Button>
    </>
  );
}

function DashboardTasks({ tasks }: { tasks: readonly DashboardTask[] }) {
  const [expanded, setExpanded] = useState<boolean>(false);
  return (
    <>
      <ItemGroup id="dashboard-task-list">
        {tasks.slice(0, expanded ? tasks.length : 4).map(({ title, due, offset }) => (
          <Item key={title} role="listitem" size="xs" variant="outline">
            <ItemContent>
              <ItemTitle>{title}</ItemTitle>
            </ItemContent>
            <ItemActions>
              <Badge variant={offset === 0 ? 'warning-light' : 'outline'}>
                <time dateTime={due}>
                  {offset === 0 ? '今天' : offset === 1 ? '明天' : due.slice(5).replace('-', '/')}
                </time>
              </Badge>
            </ItemActions>
          </Item>
        ))}
      </ItemGroup>
      <Button
        className="self-start"
        size="sm"
        variant="ghost"
        aria-expanded={expanded}
        aria-controls="dashboard-task-list"
        onClick={() => setExpanded(!expanded)}
      >
        {expanded ? '收起任务' : '查看全部任务'}{' '}
        <ArrowRight aria-hidden="true" data-icon="inline-end" />
      </Button>
    </>
  );
}

export function HomePage({ profile, updateProfile, go }: HomePageProps) {
  const [range, setRange] = useState<string>('近 7 天');
  const mode = profile?.dataSource;
  const liveMode = usesLiveData(profile) && usesLocalAccountApi;
  const scope = `${typeof profile?.email === 'string' && profile.email ? profile.email : 'local'}:live`;
  const dashboard = useMemo(
    () => dashboardWorkspace(range, { dataSource: mode }) as DashboardData | null,
    [range, mode],
  );
  const enabled = normalizeDashboardModules(profile?.homeModules);
  const modules = dashboardModules.filter(({ id }) => enabled.includes(id));
  const emptyTitle = usesEmptyData(profile) ? '暂无数据' : '数据源未接入';

  function renderModule(id: string) {
    if (id === 'tasks') {
      if (liveMode) return <LiveDashboardTasks scope={scope} />;
      if (dashboard) return <DashboardTasks tasks={dashboard.tasks} />;
      return <ModuleEmpty title={emptyTitle} />;
    }
    if (!dashboard) return <ModuleEmpty title={emptyTitle} />;
    const metric = dashboard.metrics[id];
    if (metric) return <Metric name={id} metric={metric} />;
    if (id === 'trend')
      return (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <strong className="text-2xl tabular-nums">{formatUsd(dashboard.orders.cents)}</strong>
            <PeriodBadge {...dashboard.metrics.sales} />
          </div>
          <Suspense fallback={<Skeleton className="h-56 w-full" aria-busy="true" />}>
            <SalesTrend points={dashboard.trend} range={range} />
          </Suspense>
        </>
      );
    if (id === 'channels') return <OrderOverview summary={dashboard.orders} />;
    if (id === 'tasks') return <DashboardTasks tasks={dashboard.tasks} />;
    return (
      <DashboardRows moduleId={id} rows={dashboard.sections[id]} total={dashboard.backlogs[id]} />
    );
  }

  return (
    <div className="@container min-w-0">
      <main className="grid gap-4 @2xl:p-2" aria-labelledby="dashboard-title">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <h1 id="dashboard-title" className="text-xl">
              运营总览
            </h1>
            {dashboard && <Badge variant="outline">模拟数据</Badge>}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <SegmentedControl
              label="运营总览时间范围"
              role="toolbar"
              variant="outline"
              spacing={0}
              items={HOME_RANGES}
              active={range}
              select={setRange}
            />
            <DashboardLayoutSheet
              enabled={enabled}
              onChange={(homeModules) => updateProfile({ homeModules })}
            />
          </div>
        </header>
        {modules.length === 0 ? (
          <Frame>
            <FramePanel>
              <ModuleEmpty title="没有启用模块" />
            </FramePanel>
          </Frame>
        ) : (
          <div
            className="grid grid-cols-1 gap-4 @2xl:grid-cols-2 @5xl:grid-cols-4"
            data-testid="dashboard-grid"
          >
            {modules.map(({ id, label, wide, route }) => {
              const [Icon, tone] = metricIcons[id] ?? [];
              return (
                <Frame
                  key={id}
                  spacing="sm"
                  className={wide ? 'min-w-0 @2xl:col-span-2' : 'min-w-0'}
                  role="region"
                  aria-label={label}
                  data-module={id}
                >
                  <FrameHeader className="flex-row flex-wrap items-center justify-between gap-2">
                    <FrameTitle>
                      <h2 className="flex items-center gap-2">
                        {Icon && (
                          <IconTile variant="soft" size="xs" className={tone} aria-hidden="true">
                            <Icon />
                          </IconTile>
                        )}
                        {label}
                      </h2>
                    </FrameTitle>
                    {route && (
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label={`打开${label}`}
                        onClick={() => go(route)}
                      >
                        <ArrowRight aria-hidden="true" />
                      </Button>
                    )}
                  </FrameHeader>
                  <FramePanel className="flex min-w-0 flex-col gap-2">
                    {renderModule(id)}
                  </FramePanel>
                </Frame>
              );
            })}
          </div>
        )}
      </main>
    </div>
  );
}
