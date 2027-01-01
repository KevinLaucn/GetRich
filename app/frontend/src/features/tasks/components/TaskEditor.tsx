import { Spinner } from '@/components/ui/spinner';
import { WorkspaceDatePicker } from '@/components/common/WorkspaceDatePicker';
import { useEffect, useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { WorkspaceDialogContent } from '@/components/common/WorkspaceDialogContent';
import type {
  CreateTaskLinkInput,
  CreateTaskRequest,
  TaskActionType,
  TaskOriginType,
  TaskPriority,
  TaskRecord,
  TaskStatus,
  UpdateTaskRequest,
  UpsertTaskReminderInput,
} from '@/services/tasks';
import {
  TASK_ACTION_TYPE_META,
  TASK_PRIORITY_META,
  TASK_STATUS_META,
} from '../task-status';
import { shouldUpdateTaskReminder } from '../task-reminder';
import {
  TaskReminderField,
  toLocalDateTimeInput,
  type TaskReminderValue,
} from './TaskReminderField';

export interface TaskEditorInitialDraft {
  title?: string;
  description?: string;
  status?: TaskStatus;
  priority?: TaskPriority;
  actionType?: TaskActionType;
  originType?: TaskOriginType;
  assignee?: string;
  customerLabel?: string;
  orderRef?: string;
  links?: CreateTaskLinkInput[];
}

export interface TaskEditorProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  task?: TaskRecord | null;
  initialDraft?: TaskEditorInitialDraft | null;
  defaultAssignee?: string;
  saving?: boolean;
  onSubmitCreate: (
    payload: CreateTaskRequest,
  ) => Promise<TaskRecord | void>;
  onSubmitUpdate?: (
    taskId: string,
    payload: UpdateTaskRequest,
    reminder?: UpsertTaskReminderInput | null,
  ) => Promise<TaskRecord | void>;
}

function toLocalDateInput(iso?: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function toLocalTimeInput(iso?: string | null, dueHasTime?: boolean): string {
  if (!iso || !dueHasTime) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function buildDueIso(dateStr: string, timeStr: string): {
  dueAt: string | null;
  dueHasTime: boolean;
} {
  if (!dateStr.trim()) {
    return { dueAt: null, dueHasTime: false };
  }
  if (timeStr.trim()) {
    const dt = new Date(`${dateStr}T${timeStr}`);
    if (!Number.isNaN(dt.getTime())) {
      return { dueAt: dt.toISOString(), dueHasTime: true };
    }
  }
  const dt = new Date(`${dateStr}T23:59:00`);
  return {
    dueAt: Number.isNaN(dt.getTime()) ? null : dt.toISOString(),
    dueHasTime: false,
  };
}

export function TaskEditor({
  open,
  onOpenChange,
  task,
  initialDraft,
  defaultAssignee,
  saving = false,
  onSubmitCreate,
  onSubmitUpdate,
}: TaskEditorProps) {
  const isEditing = Boolean(task);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [status, setStatus] = useState<TaskStatus>('not_started');
  const [priority, setPriority] = useState<TaskPriority>('normal');
  const [actionType, setActionType] = useState<TaskActionType>('internal');
  const [assignee, setAssignee] = useState('');
  const [customerLabel, setCustomerLabel] = useState('');
  const [orderRef, setOrderRef] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [dueTime, setDueTime] = useState('');
  const [initialDueDate, setInitialDueDate] = useState('');
  const [initialDueTime, setInitialDueTime] = useState('');
  const [reminder, setReminder] = useState<TaskReminderValue>({
    preset: 'none',
    customLocal: '',
  });
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    if (task) {
      setTitle(task.title);
      setDescription(task.description ?? '');
      setStatus(task.status);
      setPriority(task.priority);
      setActionType(task.actionType);
      setAssignee(task.assignee ?? '');
      setCustomerLabel(task.customerLabel ?? '');
      setOrderRef(task.orderRef ?? '');
      const nextDueDate = toLocalDateInput(task.dueAt);
      const nextDueTime = toLocalTimeInput(task.dueAt, task.dueHasTime);
      setDueDate(nextDueDate);
      setDueTime(nextDueTime);
      setInitialDueDate(nextDueDate);
      setInitialDueTime(nextDueTime);
      if (task.reminder && task.reminder.status === 'scheduled') {
        setReminder({
          preset: task.reminder.preset,
          customLocal:
            task.reminder.preset === 'custom'
              ? toLocalDateTimeInput(task.reminder.remindAt)
              : '',
        });
      } else {
        setReminder({ preset: 'none', customLocal: '' });
      }
      return;
    }

    setTitle(initialDraft?.title ?? '');
    setDescription(initialDraft?.description ?? '');
    setStatus(initialDraft?.status ?? 'not_started');
    setPriority(initialDraft?.priority ?? 'normal');
    setActionType(initialDraft?.actionType ?? 'internal');
    setAssignee(initialDraft?.assignee ?? defaultAssignee ?? '');
    setCustomerLabel(initialDraft?.customerLabel ?? '');
    setOrderRef(initialDraft?.orderRef ?? '');
    setDueDate('');
    setDueTime('');
    setInitialDueDate('');
    setInitialDueTime('');
    setReminder({ preset: 'none', customLocal: '' });
  }, [open, task, initialDraft, defaultAssignee]);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setError('请输入待办标题');
      return;
    }

    const dueUnchanged =
      isEditing &&
      task &&
      dueDate === initialDueDate &&
      dueTime === initialDueTime;
    const { dueAt, dueHasTime } = dueUnchanged
      ? { dueAt: task.dueAt ?? null, dueHasTime: task.dueHasTime }
      : buildDueIso(dueDate, dueTime);
    if (
      reminder.preset !== 'none' &&
      reminder.preset !== 'custom' &&
      !dueAt
    ) {
      setError('按截止时间提醒必须先设置截止日期');
      return;
    }

    const reminderChanged = !isEditing || shouldUpdateTaskReminder(reminder, task?.reminder);
    let reminderInput: UpsertTaskReminderInput | undefined;
    if (reminderChanged && reminder.preset !== 'none') {
      if (reminder.preset === 'custom') {
        const dt = new Date(reminder.customLocal);
        if (!reminder.customLocal || Number.isNaN(dt.getTime())) {
          setError('请选择有效的自定义提醒时间');
          return;
        }
        reminderInput = {
          preset: 'custom',
          remindAt: dt.toISOString(),
        };
      } else {
        reminderInput = {
          preset: reminder.preset,
        };
      }
    }

    setError(null);
    try {
      if (isEditing && task && onSubmitUpdate) {
        await onSubmitUpdate(
          task.id,
          {
            expectedVersion: task.version,
            title: trimmedTitle,
            description: description.trim() || null,
            status,
            priority,
            actionType,
            assignee: assignee.trim() || null,
            customerLabel: customerLabel.trim() || null,
            orderRef: orderRef.trim() || null,
            dueAt,
            dueHasTime,
            ...(reminderChanged ? { reminder: reminderInput ?? { preset: 'none' } } : {}),
          },
        );
      } else {
        await onSubmitCreate({
          title: trimmedTitle,
          description: description.trim() || undefined,
          status,
          priority,
          actionType,
          originType: initialDraft?.originType ?? 'manual',
          assignee: assignee.trim() || undefined,
          customerLabel: customerLabel.trim() || undefined,
          orderRef: orderRef.trim() || undefined,
          dueAt: dueAt ?? undefined,
          dueHasTime,
          links: initialDraft?.links ?? [],
          reminder: reminderInput,
        });
      }
      onOpenChange(false);
    } catch (err) {
      const msg =
        err instanceof Error && err.message ? err.message : '保存失败，请重试';
      setError(msg);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <WorkspaceDialogContent width="wide">
        <DialogHeader>
          <DialogTitle>{isEditing ? '编辑待办' : '新建待办'}</DialogTitle>
          <DialogDescription>
            {isEditing
              ? '更新待办内容、截止时间、提醒及关联业务信息。'
              : '创建正式业务待办并关联客户、邮件、社媒会话或订单参考。'}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-foreground">待办标题 *</span>
            <Input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="例如：回复 Willow Co. 亚克力立牌阶梯报价"
              maxLength={240}
              disabled={saving}
            />
          </label>

          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-foreground">说明</span>
            <Textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="补充处理要求、客户背景或核对要点…"
              rows={3}
              disabled={saving}
            />
          </label>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-foreground">状态</span>
              <Select
                value={status}
                disabled={saving}
                onValueChange={(v: string | null) => v && setStatus(v as TaskStatus)}
              >
                <SelectTrigger className="w-full" aria-label="状态">
                  <SelectValue>{TASK_STATUS_META[status].label}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {(Object.keys(TASK_STATUS_META) as TaskStatus[]).map((key) => (
                    <SelectItem key={key} value={key}>
                      {TASK_STATUS_META[key].label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-foreground">优先级</span>
              <Select
                value={priority}
                disabled={saving}
                onValueChange={(v: string | null) => v && setPriority(v as TaskPriority)}
              >
                <SelectTrigger className="w-full" aria-label="优先级">
                  <SelectValue>{TASK_PRIORITY_META[priority].label}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {(Object.keys(TASK_PRIORITY_META) as TaskPriority[]).map((key) => (
                    <SelectItem key={key} value={key}>
                      {TASK_PRIORITY_META[key].label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-foreground">处理方式</span>
              <Select
                value={actionType}
                disabled={saving}
                onValueChange={(v: string | null) => v && setActionType(v as TaskActionType)}
              >
                <SelectTrigger className="w-full" aria-label="处理方式">
                  <SelectValue>{TASK_ACTION_TYPE_META[actionType].label}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {(Object.keys(TASK_ACTION_TYPE_META) as TaskActionType[]).map((key) => (
                    <SelectItem key={key} value={key}>
                      {TASK_ACTION_TYPE_META[key].label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-foreground">负责人</span>
              <Input
                value={assignee}
                onChange={(e) => setAssignee(e.target.value)}
                placeholder="留空表示未分配"
                disabled={saving}
              />
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-foreground">关联客户</span>
              <Input
                value={customerLabel}
                onChange={(e) => setCustomerLabel(e.target.value)}
                placeholder="客户或公司名称"
                disabled={saving}
              />
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-foreground">订单参考编号</span>
              <Input
                value={orderRef}
                onChange={(e) => setOrderRef(e.target.value)}
                placeholder="如 PO-2026-0418"
                disabled={saving}
              />
            </label>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <span className="block text-xs font-medium text-foreground">截止日期与时间</span>
              <div className="grid grid-cols-2 gap-2">
                <WorkspaceDatePicker
                  aria-label="截止日期"
                  value={dueDate}
                  onValueChange={setDueDate}
                  disabled={saving}
                />
                <Input
                  type="time"
                  aria-label="截止时间"
                  value={dueTime}
                  onChange={(e) => setDueTime(e.target.value)}
                  disabled={saving || !dueDate}
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <span className="block text-xs font-medium text-foreground">提醒设置</span>
              <TaskReminderField
                value={reminder}
                hasDueAt={Boolean(dueDate)}
                disabled={saving}
                onChange={setReminder}
              />
            </div>
          </div>

          {initialDraft?.links && initialDraft.links.length > 0 && !isEditing ? (
            <div className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
              将自动关联：
              {initialDraft.links
                .map((link) => link.label || link.entityRef)
                .join('、')}
            </div>
          ) : null}

          {error ? (
            <p className="text-sm text-destructive" role="alert">
              {error}
            </p>
          ) : null}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={saving}
            >
              取消
            </Button>
            <Button type="submit" disabled={saving}>
              {saving ? <><Spinner aria-hidden="true" />保存中…</> : isEditing ? '保存修改' : '创建待办'}
            </Button>
          </DialogFooter>
        </form>
      </WorkspaceDialogContent>
    </Dialog>
  );
}
