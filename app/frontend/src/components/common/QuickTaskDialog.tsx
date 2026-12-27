import { WorkspaceDatePicker } from '@/components/common/WorkspaceDatePicker';
import { useEffect, useRef, useState, type FormEvent } from 'react';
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
import type {
  CreateTaskLinkInput,
  CreateTaskRequest,
  TaskActionType,
  TaskOriginType,
  TaskPriority,
  TaskRecord,
} from '@/generated/api';
import { WorkspaceDialogContent } from './WorkspaceDialogContent';
import { getMemoryCacheScope } from '@/lib/query-client';
import { taskDetailPath } from '@/config/page-paths';
import { navigateTo } from '@/lib/browser-navigation';
import { notify } from './notifications/notification-service';

export interface QuickTaskDraft {
  title: string;
  description?: string;
  priority?: TaskPriority;
  actionType?: TaskActionType;
  originType?: TaskOriginType;
  customerLabel?: string;
  orderRef?: string;
  links?: CreateTaskLinkInput[];
}

const PRIORITY_LABELS: Record<TaskPriority, string> = {
  low: '低',
  normal: '普通',
  high: '高',
  urgent: '紧急',
};

const ACTION_LABELS: Record<TaskActionType, string> = {
  reply_mail: '回复邮件',
  continue_chat: '继续聊天',
  check_order: '核对订单',
  internal: '内部处理',
};

export function QuickTaskDialog({
  open,
  onOpenChange,
  draft,
  onSubmit,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  draft: QuickTaskDraft | null;
  onSubmit: (payload: CreateTaskRequest) => Promise<TaskRecord>;
  onCreated?: () => void;
}) {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [priority, setPriority] = useState<TaskPriority>('normal');
  const [actionType, setActionType] = useState<TaskActionType>('internal');
  const [customerLabel, setCustomerLabel] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !draft) return;
    setError(null);
    setTitle(draft.title);
    setDescription(draft.description ?? '');
    setPriority(draft.priority ?? 'normal');
    setActionType(draft.actionType ?? 'internal');
    setCustomerLabel(draft.customerLabel ?? '');
    setDueDate('');
  }, [open, draft]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (savingRef.current || !draft) return;
    const trimmed = title.trim();
    if (!trimmed) {
      setError('请输入待办标题');
      return;
    }
    const scope = getMemoryCacheScope();
    savingRef.current = true;
    setSaving(true);
    setError(null);
    try {
      const dueAt = dueDate ? new Date(`${dueDate}T23:59:00`).toISOString() : undefined;
      const created = await onSubmit({
        title: trimmed,
        description: description.trim() || undefined,
        priority,
        actionType,
        originType: draft.originType ?? 'manual',
        customerLabel: customerLabel.trim() || undefined,
        orderRef: draft.orderRef || undefined,
        dueAt,
        dueHasTime: false,
        links: draft.links ?? [],
      });
      // A submitted task may have succeeded on the original server even if
      // this owner has left. Do not open its details or refresh the new account.
      if (scope !== getMemoryCacheScope()) return;
      notify.success({
        title: '已添加到待办任务',
        source: 'system',
        scopeKey: scope,
        action: {
          label: '查看详情',
          onClick: () => {
            if (scope === getMemoryCacheScope()) navigateTo(taskDetailPath(created.id));
          },
        },
      });
      onCreated?.();
      onOpenChange(false);
    } catch (err) {
      if (scope === getMemoryCacheScope()) setError(err instanceof Error ? err.message : '创建任务失败，请重试');
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next: boolean) => { if (!savingRef.current) onOpenChange(next); }}>
      <WorkspaceDialogContent closeDisabled={saving}>
        <DialogHeader>
          <DialogTitle>添加为待办任务</DialogTitle>
          <DialogDescription>
            将当前业务上下文关联至正式待办，可在任务中心跟进与设置提醒。
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-3.5">
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-foreground">待办标题 *</span>
            <Input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              maxLength={240}
              disabled={saving}
            />
          </label>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-foreground">处理方式</span>
              <Select
                value={actionType}
                disabled={saving}
                onValueChange={(v: string | null) => v && setActionType(v as TaskActionType)}
              >
                <SelectTrigger className="w-full" aria-label="处理方式">
                  <SelectValue>{ACTION_LABELS[actionType]}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {(Object.keys(ACTION_LABELS) as TaskActionType[]).map((k) => (
                    <SelectItem key={k} value={k}>
                      {ACTION_LABELS[k]}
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
                  <SelectValue>{PRIORITY_LABELS[priority]}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {(Object.keys(PRIORITY_LABELS) as TaskPriority[]).map((k) => (
                    <SelectItem key={k} value={k}>
                      {PRIORITY_LABELS[k]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-foreground">截止日期</span>
              <WorkspaceDatePicker
                aria-label="截止日期"
                value={dueDate}
                onValueChange={setDueDate}
                disabled={saving}
              />
            </label>
          </div>
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-foreground">关联客户</span>
            <Input
              value={customerLabel}
              onChange={(e) => setCustomerLabel(e.target.value)}
              placeholder="可选"
              disabled={saving}
            />
          </label>
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-foreground">说明</span>
            <Textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              rows={2}
              disabled={saving}
            />
          </label>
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
              {saving ? '创建中…' : '创建待办'}
            </Button>
          </DialogFooter>
        </form>
      </WorkspaceDialogContent>
    </Dialog>
  );
}
