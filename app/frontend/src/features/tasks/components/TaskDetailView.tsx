import { Spinner } from '@/components/ui/spinner';
import { useState, type FormEvent } from 'react';
import {
  ArrowLeft,
  Bell,
  CheckCircle2,
  Edit3,
  ExternalLink,
  Mail,
  MessagesSquare,
  MoreHorizontal,
  PackageCheck,
  RotateCcw,
  XCircle,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { DateTimeText } from '@/components/common/datetime';
import { ContactAvatar } from '@/components/common/ContactAvatar';
import { mailThreadPath } from '@/config/page-paths';
import { navigateTo } from '@/lib/browser-navigation';
import type {
  TaskActivityRecord,
  TaskPriority,
  TaskRecord,
  TaskStatus,
  UpsertTaskReminderInput,
} from '@/services/tasks';
import {
  isTaskOpen,
  isTaskOverdue,
  TASK_ACTION_TYPE_META,
  TASK_ORIGIN_TYPE_META,
  TASK_PRIORITY_META,
  TASK_REMINDER_PRESETS,
  toDueValueForDateTimeText,
} from '../task-status';
import { TaskPriorityBadge, TaskStatusPicker } from './TaskStatusPicker';
import {
  TaskReminderField,
  toLocalDateTimeInput,
  type TaskReminderValue,
} from './TaskReminderField';

export interface TaskDetailViewProps {
  task: TaskRecord;
  activities: TaskActivityRecord[];
  activitiesHasMore: boolean;
  activitiesLoadingMore: boolean;
  busy?: boolean;
  readOnlyPreview?: boolean;
  onOpenRoutine?: () => void;
  onBack: () => void;
  onEdit: () => void;
  onStatusChange: (nextStatus: TaskStatus) => Promise<void>;
  onPriorityChange: (nextPriority: TaskPriority) => Promise<void>;
  onReminderSave: (input: UpsertTaskReminderInput) => Promise<void>;
  onAddNote: (content: string) => Promise<void>;
  onLoadMoreActivities: () => void;
}

export function TaskDetailView({
  task,
  activities,
  activitiesHasMore,
  activitiesLoadingMore,
  busy = false,
  readOnlyPreview = false,
  onOpenRoutine,
  onBack,
  onEdit,
  onStatusChange,
  onPriorityChange,
  onReminderSave,
  onAddNote,
  onLoadMoreActivities,
}: TaskDetailViewProps) {
  const [noteInput, setNoteInput] = useState('');
  const [noteSubmitting, setNoteSubmitting] = useState(false);
  const [reminderValue, setReminderValue] = useState<TaskReminderValue>(() => ({
    preset:
      task.reminder && task.reminder.status === 'scheduled'
        ? task.reminder.preset
        : 'none',
    customLocal:
      task.reminder?.preset === 'custom'
        ? toLocalDateTimeInput(task.reminder.remindAt)
        : '',
  }));
  const [reminderOpen, setReminderOpen] = useState(false);

  const open = isTaskOpen(task.status);
  const overdue = isTaskOverdue(task.dueAt, task.dueHasTime, task.status);
  const dueDisplay = toDueValueForDateTimeText(task.dueAt, task.dueHasTime);

  const mailLink = task.links.find((l) => l.entityType === 'mail_thread');
  const chatLink = task.links.find((l) => l.entityType === 'chat_conversation');
  const customerLink = task.links.find(
    (l) => l.entityType === 'customer' || l.entityType === 'contact',
  );

  const handleNoteSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (readOnlyPreview || noteSubmitting) return;
    const trimmed = noteInput.trim();
    if (!trimmed) return;
    setNoteSubmitting(true);
    try {
      await onAddNote(trimmed);
      setNoteInput('');
    } finally {
      setNoteSubmitting(false);
    }
  };

  const handleReminderApply = async () => {
    if (readOnlyPreview) return;
    if (reminderValue.preset === 'custom') {
      const dt = new Date(reminderValue.customLocal);
      if (!reminderValue.customLocal || Number.isNaN(dt.getTime())) return;
      await onReminderSave({ preset: 'custom', remindAt: dt.toISOString() });
    } else {
      await onReminderSave({ preset: reminderValue.preset });
    }
    setReminderOpen(false);
  };

  const openMailThread = () => {
    if (!mailLink) return;
    navigateTo(mailThreadPath(mailLink.entityRef));
  };

  const openChatConversation = () => {
    if (!chatLink) return;
    const ref = chatLink.sourceAccountRef
      ? `${chatLink.sourceAccountRef}:${chatLink.entityRef}`
      : chatLink.entityRef;
    navigateTo(`/app/chat?conversation=${encodeURIComponent(ref)}`);
  };

  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-4 p-4 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onBack}
            className="shrink-0"
          >
            <ArrowLeft className="mr-1 size-4" aria-hidden="true" />
            返回任务
          </Button>
          <h1
            className={`truncate text-lg font-semibold ${
              !open ? 'text-muted-foreground line-through' : 'text-foreground'
            }`}
          >
            {task.title}
          </h1>
          <TaskPriorityBadge priority={task.priority} />
        </div>

        {!readOnlyPreview ? (
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={onEdit}
            >
              <Edit3 className="mr-1.5 size-3.5" aria-hidden="true" />
              编辑
            </Button>
            {open ? (
              <Button
                type="button"
                size="sm"
                disabled={busy}
                onClick={() => void onStatusChange('completed')}
              >
                <CheckCircle2 className="mr-1.5 size-3.5" aria-hidden="true" />
                标记完成
              </Button>
            ) : (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => void onStatusChange('not_started')}
              >
                <RotateCcw className="mr-1.5 size-3.5" aria-hidden="true" />
                重新打开
              </Button>
            )}
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label="更多任务操作"
                  />
                }
              >
                <MoreHorizontal className="size-4" aria-hidden="true" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {task.status !== 'cancelled' ? (
                  <DropdownMenuItem
                    onClick={() => void onStatusChange('cancelled')}
                  >
                    <XCircle className="mr-2 size-3.5" aria-hidden="true" />
                    取消此待办
                  </DropdownMenuItem>
                ) : (
                  <DropdownMenuItem
                    onClick={() => void onStatusChange('not_started')}
                  >
                    <RotateCcw className="mr-2 size-3.5" aria-hidden="true" />
                    恢复为未开始
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        ) : null}
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-10">
        <div className="space-y-4 lg:col-span-7">
          <Frame>
            <FrameHeader>
              <FrameTitle>任务说明</FrameTitle>
            </FrameHeader>
            <FramePanel>
              {task.description ? (
                <p className="whitespace-pre-wrap text-sm leading-relaxed text-foreground">
                  {task.description}
                </p>
              ) : (
                <p className="text-sm text-muted-foreground">暂无补充说明。</p>
              )}
            </FramePanel>
          </Frame>

          <Frame>
            <FrameHeader>
              <FrameTitle>
                业务处理（{TASK_ACTION_TYPE_META[task.actionType].label}）
              </FrameTitle>
            </FrameHeader>
            <FramePanel className="space-y-3">
              {task.actionType === 'reply_mail' ? (
                mailLink ? (
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/30 p-3">
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex items-center gap-1.5 text-sm font-medium">
                        <Mail className="size-4 text-primary" aria-hidden="true" />
                        <span className="truncate">
                          {mailLink.label || '关联邮件线程'}
                        </span>
                      </div>
                      {mailLink.subtitle ? (
                        <p className="truncate text-xs text-muted-foreground">
                          {mailLink.subtitle}
                        </p>
                      ) : null}
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={openMailThread}
                    >
                      <ExternalLink className="mr-1.5 size-3.5" aria-hidden="true" />
                      查看完整邮件并回复
                    </Button>
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    当前待办未关联邮件线程，请在下方记录沟通进展或编辑关联对象。
                  </p>
                )
              ) : null}

              {task.actionType === 'continue_chat' ? (
                chatLink ? (
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/30 p-3">
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex items-center gap-1.5 text-sm font-medium">
                        <MessagesSquare
                          className="size-4 text-primary"
                          aria-hidden="true"
                        />
                        <span className="truncate">
                          {chatLink.label || '关联社媒会话'}
                        </span>
                      </div>
                      {chatLink.subtitle ? (
                        <p className="truncate text-xs text-muted-foreground">
                          {chatLink.subtitle}
                        </p>
                      ) : null}
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={openChatConversation}
                    >
                      <ExternalLink className="mr-1.5 size-3.5" aria-hidden="true" />
                      进入原会话继续聊天
                    </Button>
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    尚未绑定社媒会话，可在网站消息中从对应会话直接关联任务。
                  </p>
                )
              ) : null}

              {task.actionType === 'check_order' ? (
                <div className="flex items-center gap-2 rounded-lg border border-border bg-muted/30 p-3 text-sm">
                  <PackageCheck
                    className="size-4 text-primary"
                    aria-hidden="true"
                  />
                  <span>
                    订单参考编号：
                    <strong className="font-medium">
                      {task.orderRef || '未填写'}
                    </strong>
                  </span>
                </div>
              ) : null}

              {!readOnlyPreview ? (
                <form onSubmit={handleNoteSubmit} className="space-y-2">
                  <Textarea
                    value={noteInput}
                    onChange={(e) => setNoteInput(e.target.value)}
                    placeholder="添加处理记录、核对结果或客户沟通纪要…"
                    rows={2}
                    disabled={noteSubmitting}
                  />
                  <div className="flex justify-end">
                    <Button
                      type="submit"
                      size="sm"
                      variant="outline"
                      disabled={noteSubmitting || !noteInput.trim()}
                    >
                      {noteSubmitting ? '提交中…' : '添加处理记录'}
                    </Button>
                  </div>
                </form>
              ) : null}
            </FramePanel>
          </Frame>

          <Frame>
            <FrameHeader>
              <FrameTitle>活动历史</FrameTitle>
            </FrameHeader>
            <FramePanel>
              {activities.length === 0 ? (
                <p className="text-xs text-muted-foreground">暂无活动记录。</p>
              ) : (
                <ul className="space-y-3">
                  {activities.map((item) => (
                    <li
                      key={item.id}
                      className="flex items-start justify-between gap-3 border-b border-border/60 pb-2.5 last:border-b-0 last:pb-0"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <p className="text-sm text-foreground">{item.summary}</p>
                        <p className="text-xs text-muted-foreground">
                          {item.actorSubject}
                        </p>
                      </div>
                      <span className="shrink-0 text-xs text-muted-foreground">
                        <DateTimeText value={item.createdAt} mode="compact" />
                      </span>
                    </li>
                  ))}
                </ul>
              )}
              {activitiesHasMore ? (
                <div className="mt-3 flex justify-center">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={activitiesLoadingMore}
                    onClick={onLoadMoreActivities}
                  >
                    {activitiesLoadingMore ? <><Spinner aria-hidden="true" />加载中…</> : '加载更多记录'}
                  </Button>
                </div>
              ) : null}
            </FramePanel>
          </Frame>
        </div>

        <div className="space-y-4 lg:col-span-3">
          <Frame>
            <FrameHeader>
              <FrameTitle>任务属性</FrameTitle>
            </FrameHeader>
            <FramePanel className="space-y-3.5 text-sm">
              <div className="space-y-1">
                <span className="text-xs text-muted-foreground">状态</span>
                <TaskStatusPicker
                  value={task.status}
                  disabled={busy || readOnlyPreview}
                  onChange={(next) => void onStatusChange(next)}
                />
              </div>

              <div className="space-y-1">
                <span className="text-xs text-muted-foreground">优先级</span>
                <Select
                  value={task.priority}
                  disabled={busy || readOnlyPreview}
                  onValueChange={(next: string | null) => {
                    if (next) void onPriorityChange(next as TaskPriority);
                  }}
                >
                  <SelectTrigger className="w-full" aria-label="任务优先级">
                    <SelectValue>
                      {TASK_PRIORITY_META[task.priority].label}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {(Object.keys(TASK_PRIORITY_META) as TaskPriority[]).map(
                      (key) => (
                        <SelectItem key={key} value={key}>
                          {TASK_PRIORITY_META[key].label}
                        </SelectItem>
                      ),
                    )}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1">
                <span className="text-xs text-muted-foreground">负责人</span>
                {task.assignee ? (
                  <div className="flex items-center gap-2">
                    <ContactAvatar displayName={task.assignee} className="size-6 text-[11px]" />
                    <span className="truncate text-sm">{task.assignee}</span>
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground">未分配</p>
                )}
              </div>

              <div className="space-y-1">
                <span className="text-xs text-muted-foreground">截止时间</span>
                {dueDisplay ? (
                  <p
                    className={
                      overdue
                        ? 'text-sm font-medium text-destructive'
                        : 'text-sm text-foreground'
                    }
                  >
                    <DateTimeText value={dueDisplay} mode="detail" />
                  </p>
                ) : (
                  <p className="text-xs text-muted-foreground">未设置</p>
                )}
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs text-muted-foreground">提醒</span>
                  {!readOnlyPreview ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => setReminderOpen((v) => !v)}
                    >
                      {reminderOpen ? '收起' : '修改'}
                    </Button>
                  ) : null}
                </div>
                {task.reminder && task.reminder.status === 'scheduled' ? (
                  <div className="flex items-center gap-1.5 text-xs text-foreground">
                    <Bell className="size-3.5 text-primary" aria-hidden="true" />
                    <span>
                      {
                        TASK_REMINDER_PRESETS.find(
                          (p) => p.value === task.reminder?.preset,
                        )?.label
                      }
                      （<DateTimeText value={task.reminder.remindAt} mode="compact" />）
                    </span>
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground">未开启提醒</p>
                )}

                {reminderOpen && !readOnlyPreview ? (
                  <div className="space-y-2 rounded-lg border border-border bg-muted/30 p-2.5">
                    <TaskReminderField
                      value={reminderValue}
                      hasDueAt={Boolean(task.dueAt)}
                      disabled={busy}
                      onChange={setReminderValue}
                    />
                    <Button
                      type="button"
                      size="sm"
                      className="w-full"
                      disabled={busy}
                      onClick={() => void handleReminderApply()}
                    >
                      保存提醒
                    </Button>
                  </div>
                ) : null}
              </div>

              <div className="space-y-1">
                <span className="text-xs text-muted-foreground">关联客户</span>
                <p className="text-sm">
                  {task.customerLabel || customerLink?.label || '未关联'}
                </p>
              </div>

              <div className="space-y-1">
                <span className="text-xs text-muted-foreground">任务来源</span>
                {task.originType === 'routine' && onOpenRoutine ? (
                  <div>
                    <Button variant="link" size="sm" onClick={onOpenRoutine}>
                      由例行任务生成 · 查看运行记录
                    </Button>
                  </div>
                ) : (
                  <p className="text-sm">{TASK_ORIGIN_TYPE_META[task.originType].label}</p>
                )}
              </div>

              <div className="space-y-1">
                <span className="text-xs text-muted-foreground">创建人</span>
                <p className="truncate text-xs text-muted-foreground">
                  {task.createdBy}
                </p>
              </div>

              <div className="space-y-1">
                <span className="text-xs text-muted-foreground">创建时间</span>
                <p className="text-xs text-muted-foreground">
                  <DateTimeText value={task.createdAt} mode="detail" />
                </p>
              </div>
            </FramePanel>
          </Frame>
        </div>
      </div>
    </div>
  );
}
