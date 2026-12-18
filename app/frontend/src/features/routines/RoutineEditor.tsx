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
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { WorkspaceDialogContent } from '@/components/common/WorkspaceDialogContent';
import {
  ROUTINE_TRIGGER_OPTIONS,
  type RoutineRule,
  type RoutineTriggerSource,
} from '@/services/mock/routine-fixtures';
import {
  TASK_ACTION_TYPE_META,
  TASK_PRIORITY_META,
  type TaskActionType,
  type TaskPriority,
} from '@/services/tasks';

export interface RoutineEditorProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  rule?: RoutineRule | null;
  onSave: (draft: Omit<RoutineRule, 'id'>, editingId?: string) => void;
}

export function RoutineEditor({
  open,
  onOpenChange,
  rule,
  onSave,
}: RoutineEditorProps) {
  const [name, setName] = useState('');
  const [triggerSource, setTriggerSource] =
    useState<RoutineTriggerSource>('mail_inquiry');
  const [scheduleCron, setScheduleCron] = useState('每天 09:00');
  const [conditionPrompt, setConditionPrompt] = useState('');
  const [actionSummary, setActionSummary] = useState('创建跟进待办');
  const [taskTitleTemplate, setTaskTitleTemplate] = useState('');
  const [taskActionType, setTaskActionType] =
    useState<TaskActionType>('reply_mail');
  const [taskPriority, setTaskPriority] = useState<TaskPriority>('normal');
  const [defaultAssignee, setDefaultAssignee] = useState('当前账号');
  const [autoRunEnabled, setAutoRunEnabled] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    if (rule) {
      setName(rule.name);
      setTriggerSource(rule.triggerSource);
      setScheduleCron(rule.scheduleCron ?? '每天 09:00');
      setConditionPrompt(rule.conditionPrompt);
      setActionSummary(rule.actionSummary);
      setTaskTitleTemplate(rule.taskTitleTemplate);
      setTaskActionType(rule.taskActionType);
      setTaskPriority(rule.taskPriority);
      setDefaultAssignee(rule.defaultAssignee);
      setAutoRunEnabled(rule.autoRunEnabled);
      return;
    }

    setName('');
    setTriggerSource('mail_inquiry');
    setScheduleCron('每天 09:00');
    setConditionPrompt('AI 判断是否需要报价或人工介入');
    setActionSummary('创建跟进待办');
    setTaskTitleTemplate('跟进新询盘：{{sender}}');
    setTaskActionType('reply_mail');
    setTaskPriority('normal');
    setDefaultAssignee('当前账号');
    setAutoRunEnabled(true);
  }, [open, rule]);

  const activeTrigger =
    ROUTINE_TRIGGER_OPTIONS.find((item) => item.value === triggerSource) ??
    ROUTINE_TRIGGER_OPTIONS[0];

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      setError('请输入例行任务名称');
      return;
    }
    if (!taskTitleTemplate.trim()) {
      setError('请输入生成的待办标题模板');
      return;
    }
    if (triggerSource === 'schedule' && !scheduleCron.trim()) {
      setError('定时执行规则必须填写运行时间');
      return;
    }
    onSave(
      {
        name: name.trim(),
        triggerSource,
        triggerSummary:
          triggerSource === 'schedule'
            ? scheduleCron.trim()
            : activeTrigger.label,
        scheduleCron:
          triggerSource === 'schedule' ? scheduleCron.trim() : undefined,
        conditionPrompt: conditionPrompt.trim() || activeTrigger.defaultSummary,
        actionSummary: actionSummary.trim() || '创建待办',
        taskTitleTemplate: taskTitleTemplate.trim(),
        taskActionType,
        taskPriority,
        defaultAssignee: defaultAssignee.trim() || '当前账号',
        autoRunEnabled,
        lastRunAt: rule?.lastRunAt,
      },
      rule?.id,
    );
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <WorkspaceDialogContent width="wide">
        <DialogHeader>
          <DialogTitle>{rule ? '编辑例行任务' : '新建例行任务'}</DialogTitle>
          <DialogDescription>
            例行任务目前仅供配置预览，暂未启用实际自动执行。
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-foreground">规则名称 *</span>
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如：新询价跟进"
            />
          </label>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-foreground">触发来源</span>
              <Select
                value={triggerSource}
                onValueChange={(v: string | null) =>
                  v && setTriggerSource(v as RoutineTriggerSource)
                }
              >
                <SelectTrigger className="w-full" aria-label="触发来源">
                  <SelectValue>{activeTrigger.label}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {ROUTINE_TRIGGER_OPTIONS.map((opt) => (
                    <SelectItem key={opt.value} value={opt.value}>
                      {opt.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>

            {triggerSource === 'schedule' ? (
              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-foreground">定时配置 *</span>
                <Input
                  value={scheduleCron}
                  onChange={(e) => setScheduleCron(e.target.value)}
                  placeholder="例如：每天 09:00"
                />
              </label>
            ) : (
              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-foreground">默认负责人</span>
                <Input
                  value={defaultAssignee}
                  onChange={(e) => setDefaultAssignee(e.target.value)}
                  placeholder="当前账号"
                />
              </label>
            )}
          </div>

          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-foreground">判断条件与执行内容</span>
            <Textarea
              value={conditionPrompt}
              onChange={(e) => setConditionPrompt(e.target.value)}
              rows={2}
              placeholder="描述 AI 或规则判断条件…"
            />
          </label>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-foreground">待办标题模板 *</span>
              <Input
                value={taskTitleTemplate}
                onChange={(e) => setTaskTitleTemplate(e.target.value)}
                placeholder="跟进报价：{{sender}}"
              />
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-foreground">处理方式</span>
              <Select
                value={taskActionType}
                onValueChange={(v: string | null) => v && setTaskActionType(v as TaskActionType)}
              >
                <SelectTrigger className="w-full" aria-label="处理方式">
                  <SelectValue>
                    {TASK_ACTION_TYPE_META[taskActionType].label}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {(Object.keys(TASK_ACTION_TYPE_META) as TaskActionType[]).map(
                    (key) => (
                      <SelectItem key={key} value={key}>
                        {TASK_ACTION_TYPE_META[key].label}
                      </SelectItem>
                    ),
                  )}
                </SelectContent>
              </Select>
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-foreground">默认优先级</span>
              <Select
                value={taskPriority}
                onValueChange={(v: string | null) => v && setTaskPriority(v as TaskPriority)}
              >
                <SelectTrigger className="w-full" aria-label="默认优先级">
                  <SelectValue>
                    {TASK_PRIORITY_META[taskPriority].label}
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
            </label>
          </div>

          <div className="flex items-center justify-between rounded-lg border border-border px-3 py-2.5">
            <div>
              <p className="text-sm font-medium">自动运行开关（模拟配置）</p>
              <p className="text-xs text-muted-foreground">
                关闭后仍支持点击「立即运行」进行单次模拟演示
              </p>
            </div>
            <Switch
              checked={autoRunEnabled}
              aria-label="自动运行开关"
              onCheckedChange={setAutoRunEnabled}
            />
          </div>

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
            >
              取消
            </Button>
            <Button type="submit">保存规则</Button>
          </DialogFooter>
        </form>
      </WorkspaceDialogContent>
    </Dialog>
  );
}
