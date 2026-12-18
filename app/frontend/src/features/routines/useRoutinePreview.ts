import { useMemo, useState } from 'react';
import {
  INITIAL_ROUTINE_RULES,
  INITIAL_ROUTINE_RUNS,
  ROUTINE_TRIGGER_OPTIONS,
  type RoutineRule,
  type RoutineRunRecord,
  type RoutineRunTriggerMode,
  type SimulatedTaskPreview,
} from '@/services/mock/routine-fixtures';

export type RoutineFilterKey = 'all' | 'enabled' | 'disabled';

export function useRoutinePreview(isEmptyMode = false) {
  const [rules, setRules] = useState<RoutineRule[]>(() =>
    isEmptyMode ? [] : [...INITIAL_ROUTINE_RULES],
  );
  const [runs, setRuns] = useState<RoutineRunRecord[]>(() =>
    isEmptyMode ? [] : [...INITIAL_ROUTINE_RUNS],
  );

  const counts = useMemo(
    () => ({
      all: rules.length,
      enabled: rules.filter((r) => r.autoRunEnabled).length,
      disabled: rules.filter((r) => !r.autoRunEnabled).length,
    }),
    [rules],
  );

  const toggleAutoRun = (ruleId: string, enabled: boolean): void => {
    setRules((prev) =>
      prev.map((rule) =>
        rule.id === ruleId ? { ...rule, autoRunEnabled: enabled } : rule,
      ),
    );
  };

  const saveRule = (draft: Omit<RoutineRule, 'id'>, editingId?: string): void => {
    if (editingId) {
      setRules((prev) =>
        prev.map((rule) =>
          rule.id === editingId ? { ...rule, ...draft, id: editingId } : rule,
        ),
      );
      return;
    }
    const id = `routine-sim-${Date.now()}`;
    setRules((prev) => [{ ...draft, id }, ...prev]);
  };

  const runRuleNow = (ruleId: string): RoutineRunRecord | null => {
    const rule = rules.find((r) => r.id === ruleId);
    if (!rule) return null;
    const nowIso = new Date().toISOString();
    const triggerOpt = ROUTINE_TRIGGER_OPTIONS.find(
      (opt) => opt.value === rule.triggerSource,
    );
    const mode: RoutineRunTriggerMode = 'manual';
    const simulatedTask: SimulatedTaskPreview = {
      id: `sim-task-${Date.now()}`,
      title: rule.taskTitleTemplate.replace('{{sender}}', '示例客户（模拟）'),
      customerLabel: '示例客户（模拟预览）',
      priority: rule.taskPriority,
      actionType: rule.taskActionType,
      assignee: rule.defaultAssignee || '当前账号',
      description: `由例行规则「${rule.name}」模拟立即运行生成（触发来源：${triggerOpt?.label ?? rule.triggerSummary}）。此预览不会写入正式待办数据库。`,
      dueHint: '24 小时内',
    };

    const record: RoutineRunRecord = {
      id: `run-${Date.now()}`,
      ruleId: rule.id,
      ruleName: rule.name,
      triggerMode: mode,
      ranAt: nowIso,
      outcome: 'succeeded',
      resultSummary: `模拟立即运行成功：生成 1 条待办预览「${simulatedTask.title}」`,
      simulatedTask,
    };

    setRules((prev) =>
      prev.map((item) =>
        item.id === rule.id ? { ...item, lastRunAt: nowIso } : item,
      ),
    );
    setRuns((prev) => [record, ...prev]);
    return record;
  };

  return {
    rules,
    runs,
    counts,
    toggleAutoRun,
    saveRule,
    runRuleNow,
  };
}
