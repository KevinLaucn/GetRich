import { Fragment, useState } from 'react';
import {
  ArrowRight,
  ArrowUpRight,
  ChevronRight,
  Clock3,
  KeyRound,
  Play,
  Plus,
  Workflow,
} from 'lucide-react';
import { DateTimeText } from '@/components/common/datetime';
import { notify } from '@/components/common/notifications';
import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { Badge } from '@/components/reui/badge';
import { Frame, FrameFooter, FramePanel, FrameTitle } from '@/components/reui/frame';
import { Button } from '@/components/ui/button';
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import type { RoutineRecord } from '@/generated/api/types.gen';
import { getMemoryCacheScope } from '@/lib/query-client';
import { routineError, toggleRoutine } from '@/services/routines';
import { RoutineActions, type RoutineAction } from './RoutineActions';
import { RunRow, type HistoryTarget } from './RoutineHistoryDialog';
import { actions, caption, externalActionNames, triggers } from './studio/catalog';
import { ActionConfirmation } from './studio/ActionConfirmation';
import { refreshRoutines, type useRoutines } from './useRoutines';

export type LiveRoutineFilter = 'all' | 'enabled' | 'disabled' | 'draft';

function triggerTitle(rule: RoutineRecord) {
  const trigger = rule.publishedTrigger ?? rule.definition.trigger;
  if (trigger.kind === 'chat') return triggers.chat.title + ' · ' + caption(trigger);
  return trigger.kind === 'schedule' ? caption(trigger) : triggers[trigger.kind].title;
}

function matches(rule: RoutineRecord, filter: LiveRoutineFilter, search: string) {
  const state = !rule.publishedRevision ? 'draft' : rule.enabled ? 'enabled' : 'disabled';
  return (
    (filter === 'all' || state === filter) &&
    [
      rule.name,
      triggerTitle(rule),
      ...rule.definition.nodes.map((node) => actions[node.kind].title + (node.title ?? '')),
    ]
      .join(' ')
      .toLowerCase()
      .includes(search.trim().toLowerCase())
  );
}

const covers = {
  mail: 'from-info/5 to-primary/15',
  chat: 'from-success/5 to-info/15',
  schedule: 'from-destructive/5 to-destructive/15',
  manual: 'from-success/5 to-success/15',
  webhook: 'from-info/5 to-info/15',
};

function RoutineCover({ rule }: { rule: RoutineRecord }) {
  const { trigger, first, nodes } = rule.definition;
  const path = [triggers[trigger.kind]];
  let next: string | undefined | null = first;
  while (next && path.length < 4) {
    const node = nodes.find((n) => n.id === next);
    if (!node) break;
    path.push(actions[node.kind]);
    next = node.next ?? node.otherwise;
  }
  return (
    <span
      className={`flex h-28 items-center justify-center gap-1 bg-linear-to-r ${covers[trigger.kind]}`}
      aria-hidden="true"
    >
      {path.map(({ icon: Icon, tone }, index) => (
        <Fragment key={index}>
          {index > 0 && <ArrowRight className="size-4 text-muted-foreground" />}
          <Badge size="xl" variant="outline" className="size-10 bg-card">
            <Icon className={`size-4 ${tone}`} />
          </Badge>
        </Fragment>
      ))}
    </span>
  );
}

export function RoutineGallery({
  routines,
  filter,
  search,
  onEdit,
  onHistory,
  onClear,
}: {
  routines: ReturnType<typeof useRoutines>;
  filter: LiveRoutineFilter;
  search: string;
  onEdit: (rule?: RoutineRecord) => void;
  onHistory: (target: HistoryTarget) => void;
  onClear: () => void;
}) {
  const { rules, runs, query } = routines;
  const visible = rules.filter((r) => matches(r, filter, search));
  const recent = runs.filter((run) => visible.some((rule) => rule.id === run.ruleId)).slice(0, 3);
  const [action, setAction] = useState<RoutineAction>();
  const [busy, setBusy] = useState(false);
  const [enabling, setEnabling] = useState<RoutineRecord>();
  const scope = getMemoryCacheScope();
  async function toggle(rule: RoutineRecord, enabled: boolean) {
    if (busy || scope !== getMemoryCacheScope()) return;
    setBusy(true);
    try {
      await toggleRoutine(rule, enabled);
      setEnabling(undefined);
      await refreshRoutines(scope);
    } catch (error) {
      if (scope !== getMemoryCacheScope()) return;
      notify.error({ title: routineError(error, '未能更改运行状态') });
      void query.refetch();
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="@container mx-auto max-w-7xl space-y-6">
      {query.isError && (
        <Button variant="outline" size="sm" onClick={() => void query.refetch()}>
          加载例行任务失败，重试
        </Button>
      )}
      {!query.isLoading && !query.isError && !visible.length && (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Workflow aria-hidden="true" />
            </EmptyMedia>
            <EmptyTitle>{rules.length ? '没有匹配的例行任务' : '暂无例行任务'}</EmptyTitle>
          </EmptyHeader>
          {rules.length ? (
            <Button variant="outline" onClick={onClear}>
              清除筛选
            </Button>
          ) : (
            <Button onClick={() => onEdit()}>
              <Plus />
              新建例行任务
            </Button>
          )}
        </Empty>
      )}
      <div className="grid min-w-0 grid-cols-1 gap-4 @2xl:grid-cols-2 @4xl:grid-cols-3">
        {query.isLoading &&
          [1, 2, 3].map((id) => (
            <Frame key={id} dense>
              <FramePanel className="p-0">
                <Skeleton className="h-28 w-full" />
                <div className="space-y-1 p-4">
                  <Skeleton className="h-5 w-2/3" />
                  <Skeleton className="h-5 w-1/2" />
                </div>
              </FramePanel>
              <FrameFooter>
                <Skeleton className="h-7 w-full" />
              </FrameFooter>
            </Frame>
          ))}
        {visible.map((rule) => {
          const last = runs.find((run) => run.ruleId === rule.id);
          const published = Boolean(rule.publishedRevision);
          const webhook = rule.publishedTrigger?.kind === 'webhook';
          const draft = published && rule.revision !== rule.publishedRevision;
          return (
            <Frame dense key={rule.id} className="min-w-0">
              <FramePanel className="p-0">
                <WorkspaceAction
                  className="block w-full text-left"
                  aria-label={'编辑 ' + rule.name}
                  onClick={() => onEdit(rule)}
                >
                  <RoutineCover rule={rule} />
                  <span className="block space-y-1 p-4">
                    <span className="flex items-center gap-2">
                      <span className="flex-1 truncate font-semibold">{rule.name}</span>
                      {draft && <Badge variant="warning-light">有未发布更改</Badge>}
                      <ArrowUpRight className="size-4 text-muted-foreground" />
                    </span>
                    <span className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
                      {triggerTitle(rule)} · {rule.definition.nodes.length} 个步骤
                      {rule.enabled && rule.nextFireAt && (
                        <>
                          {' '}
                          · 下次 <DateTimeText value={rule.nextFireAt} tooltip={false} />
                        </>
                      )}
                      {webhook && !rule.hasKey && <Badge variant="warning-light">待配置密钥</Badge>}
                    </span>
                  </span>
                </WorkspaceAction>
              </FramePanel>
              <FrameFooter>
                <div className="flex flex-wrap items-center gap-1">
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={rule.name + '运行记录'}
                    onClick={() => onHistory({ ruleId: rule.id })}
                  >
                    <Clock3 aria-hidden="true" />
                    {last ? <DateTimeText value={last.createdAt} tooltip={false} /> : '运行记录'}
                  </Button>
                  {published &&
                    (rule.publishedActions.includes('reply_chat') ? (
                      <span className="text-xs text-muted-foreground">仅原会话触发</span>
                    ) : (
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        aria-label={'立即运行 ' + rule.name}
                        title="立即运行"
                        onClick={() => setAction({ kind: 'run', rule })}
                      >
                        <Play />
                      </Button>
                    ))}
                  {webhook && (
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label={'配置 Webhook ' + rule.name}
                      title="接收地址与签名密钥"
                      onClick={() => setAction({ kind: 'webhook', rule })}
                    >
                      <KeyRound />
                    </Button>
                  )}
                  <span className="ml-auto flex items-center gap-2 text-xs text-muted-foreground">
                    {!published ? (
                      '草稿'
                    ) : rule.publishedTrigger?.kind === 'manual' ? (
                      '手动'
                    ) : (
                      <>
                        {rule.enabled ? '已启用' : '已暂停'}
                        <Switch
                          checked={rule.enabled}
                          aria-label={'启用 ' + rule.name}
                          disabled={busy}
                          onCheckedChange={(enabled: boolean) => {
                            if (enabled && rule.publishedActions.length) setEnabling(rule);
                            else void toggle(rule, enabled);
                          }}
                        />
                      </>
                    )}
                  </span>
                </div>
              </FrameFooter>
            </Frame>
          );
        })}
      </div>
      {recent.length > 0 && (
        <section>
          <div className="flex items-center justify-between">
            <FrameTitle>最近运行</FrameTitle>
            <Button size="sm" variant="ghost" onClick={() => onHistory({})}>
              查看全部 <ChevronRight />
            </Button>
          </div>
          <div className="divide-y divide-border">
            {recent.map((run) => (
              <RunRow
                run={run}
                key={run.id}
                onSelect={() => onHistory({ run, ruleId: run.ruleId })}
              />
            ))}
          </div>
        </section>
      )}
      {enabling && (
        <ActionConfirmation
          name={enabling.name}
          action="启用"
          effects={externalActionNames(enabling.publishedActions)}
          busy={busy}
          confirm={() => void toggle(enabling, true)}
          close={() => setEnabling(undefined)}
        />
      )}
      {action && (
        <RoutineActions
          action={action}
          onClose={() => setAction(undefined)}
          onRun={(run) => {
            setAction(undefined);
            onHistory({ run, ruleId: run.ruleId });
          }}
        />
      )}
    </section>
  );
}
