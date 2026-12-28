import { Edit3, Play } from 'lucide-react';
import { Badge } from '@/components/reui/badge';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { ContactAvatar } from '@/components/common/ContactAvatar';
import { DateTimeText } from '@/components/common/datetime';
import type { RoutineRule } from '@/services/mock/routine-fixtures';

export interface RoutineListProps {
  rules: RoutineRule[];
  onToggleAutoRun: (ruleId: string, enabled: boolean) => void;
  onRunNow: (ruleId: string) => void;
  onEdit: (rule: RoutineRule) => void;
}

export function RoutineList({
  rules,
  onToggleAutoRun,
  onRunNow,
  onEdit,
}: RoutineListProps) {
  return (
    <div className="flex flex-col">
      <div className="border-b border-border bg-muted/30 px-4 py-2 text-xs text-muted-foreground">
        例行任务目前仅供配置预览，暂未启用实际自动执行。点击「立即运行」仅生成隔离的模拟运行记录，不会写入正式待办。
      </div>

      {rules.length === 0 ? (
        <div className="p-10 text-center text-sm text-muted-foreground">
          当前筛选下暂无例行规则。
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr className="border-b border-border bg-muted/20 text-left text-xs font-medium text-muted-foreground">
                <th className="px-4 py-2.5">名称与触发条件</th>
                <th className="px-3 py-2.5">执行内容与生成待办</th>
                <th className="w-36 px-3 py-2.5">默认负责人</th>
                <th className="w-28 px-3 py-2.5">自动运行</th>
                <th className="w-40 px-4 py-2.5 text-right">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {rules.map((rule) => (
                <tr key={rule.id} className="hover:bg-muted/30">
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-2">
                      <span className="font-medium text-foreground">
                        {rule.name}
                      </span>
                      <Badge variant="outline" className="text-[11px]">
                        {rule.triggerSummary}
                      </Badge>
                    </div>
                    {rule.lastRunAt ? (
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        最近模拟运行：
                        <DateTimeText value={rule.lastRunAt} mode="compact" />
                      </p>
                    ) : null}
                  </td>
                  <td className="px-3 py-3">
                    <p className="text-xs text-foreground">
                      {rule.conditionPrompt}
                    </p>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      → {rule.actionSummary}（模板：{rule.taskTitleTemplate}）
                    </p>
                  </td>
                  <td className="px-3 py-3">
                    <div className="flex items-center gap-2">
                      <ContactAvatar
                        displayName={rule.defaultAssignee}
                        className="size-6 text-[11px]"
                      />
                      <span className="truncate text-xs">
                        {rule.defaultAssignee}
                      </span>
                    </div>
                  </td>
                  <td className="px-3 py-3">
                    <Switch
                      checked={rule.autoRunEnabled}
                      aria-label={`自动运行 ${rule.name}`}
                      onCheckedChange={(checked: boolean) =>
                        onToggleAutoRun(rule.id, checked)
                      }
                    />
                  </td>
                  <td className="px-4 py-3 text-right">
                    <div className="inline-flex items-center gap-1.5">
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        onClick={() => onRunNow(rule.id)}
                      >
                        <Play className="mr-1 size-3" aria-hidden="true" />
                        立即运行
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        aria-label={`编辑 ${rule.name}`}
                        onClick={() => onEdit(rule)}
                      >
                        <Edit3 className="size-3.5" aria-hidden="true" />
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
