import type { TaskActionType, TaskPriority } from '@/services/tasks';

export type RoutineTriggerSource =
  | 'mail_inquiry'
  | 'web_custom_request'
  | 'instagram_dm'
  | 'whatsapp_message'
  | 'custom_webhook'
  | 'schedule';

export type RoutineRunTriggerMode = 'manual' | 'event' | 'schedule';
export type RoutineRunOutcome = 'succeeded' | 'failed' | 'skipped' | 'no_task';

export interface RoutineRule {
  id: string;
  name: string;
  triggerSource: RoutineTriggerSource;
  triggerSummary: string;
  scheduleCron?: string;
  conditionPrompt: string;
  actionSummary: string;
  taskTitleTemplate: string;
  taskActionType: TaskActionType;
  taskPriority: TaskPriority;
  defaultAssignee: string;
  autoRunEnabled: boolean;
  lastRunAt?: string;
}

export interface SimulatedTaskPreview {
  id: string;
  title: string;
  customerLabel: string;
  priority: TaskPriority;
  actionType: TaskActionType;
  assignee: string;
  description: string;
  dueHint: string;
}

export interface RoutineRunRecord {
  id: string;
  ruleId: string;
  ruleName: string;
  triggerMode: RoutineRunTriggerMode;
  ranAt: string;
  outcome: RoutineRunOutcome;
  resultSummary: string;
  simulatedTask?: SimulatedTaskPreview;
}

export const ROUTINE_TRIGGER_OPTIONS: readonly {
  value: RoutineTriggerSource;
  label: string;
  mode: RoutineRunTriggerMode;
  defaultSummary: string;
}[] = [
  {
    value: 'mail_inquiry',
    label: '收到新询价邮件',
    mode: 'event',
    defaultSummary: '收到新询价邮件时识别报价需求',
  },
  {
    value: 'web_custom_request',
    label: '网站收到定制需求',
    mode: 'event',
    defaultSummary: '独立站表单收到定制询盘时整理参数',
  },
  {
    value: 'instagram_dm',
    label: 'Instagram 收到私信',
    mode: 'event',
    defaultSummary: 'Instagram 私信包含定制意向时建待办',
  },
  {
    value: 'whatsapp_message',
    label: 'WhatsApp 收到消息',
    mode: 'event',
    defaultSummary: 'WhatsApp 客户询问交期或样品时提醒跟进',
  },
  {
    value: 'custom_webhook',
    label: '自定义 Webhook',
    mode: 'event',
    defaultSummary: '收到外部订单或打样事件时核对信息',
  },
  {
    value: 'schedule',
    label: '定时执行',
    mode: 'schedule',
    defaultSummary: '按每日/每周固定时间扫描待确认事项',
  },
];

export const INITIAL_ROUTINE_RULES: RoutineRule[] = [
  {
    id: 'routine-inquiry-quote',
    name: '新询价跟进',
    triggerSource: 'mail_inquiry',
    triggerSummary: '收到新询价邮件',
    conditionPrompt: 'AI 判断邮件是否包含产品规格、数量或报价请求',
    actionSummary: '创建报价跟进待办',
    taskTitleTemplate: '跟进客户报价：{{sender}}',
    taskActionType: 'reply_mail',
    taskPriority: 'high',
    defaultAssignee: '当前账号',
    autoRunEnabled: true,
    lastRunAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
  },
  {
    id: 'routine-proof-check',
    name: '每日校稿检查',
    triggerSource: 'schedule',
    triggerSummary: '每天上午 9 点',
    scheduleCron: '每天 09:00',
    conditionPrompt: '检查超过 24 小时未确认的设计稿',
    actionSummary: '创建跟进待办',
    taskTitleTemplate: '提醒客户确认设计稿',
    taskActionType: 'internal',
    taskPriority: 'normal',
    defaultAssignee: '当前账号',
    autoRunEnabled: true,
    lastRunAt: new Date(Date.now() - 6 * 3600_000).toISOString(),
  },
  {
    id: 'routine-ig-custom',
    name: '社媒定制咨询',
    triggerSource: 'instagram_dm',
    triggerSummary: 'Instagram 收到私信',
    conditionPrompt: '识别定制工艺、Logo 印刷或批量采购咨询',
    actionSummary: '创建回复待办',
    taskTitleTemplate: '回复 Instagram 定制咨询',
    taskActionType: 'continue_chat',
    taskPriority: 'high',
    defaultAssignee: '当前账号',
    autoRunEnabled: false,
    lastRunAt: new Date(Date.now() - 26 * 3600_000).toISOString(),
  },
  {
    id: 'routine-order-delivery',
    name: '订单交付检查',
    triggerSource: 'custom_webhook',
    triggerSummary: '收到订单事件',
    conditionPrompt: '核对收货地址、报关信息与预计交付日期',
    actionSummary: '创建核对待办',
    taskTitleTemplate: '核对订单地址与交付日期',
    taskActionType: 'check_order',
    taskPriority: 'normal',
    defaultAssignee: '当前账号',
    autoRunEnabled: true,
    lastRunAt: new Date(Date.now() - 12 * 3600_000).toISOString(),
  },
];

export const INITIAL_ROUTINE_RUNS: RoutineRunRecord[] = [
  {
    id: 'run-1',
    ruleId: 'routine-inquiry-quote',
    ruleName: '新询价跟进',
    triggerMode: 'event',
    ranAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
    outcome: 'succeeded',
    resultSummary: '模拟识别到 1 封含 MOQ 报价请求的询价邮件，生成模拟待办预览',
    simulatedTask: {
      id: 'sim-task-1',
      title: '跟进客户报价：Willow Co.',
      customerLabel: 'Willow Co.',
      priority: 'high',
      actionType: 'reply_mail',
      assignee: '当前账号',
      description: '客户询问 500 件亚克力立牌阶梯报价与打样周期（模拟预览，未写入正式待办库）。',
      dueHint: '24 小时内',
    },
  },
  {
    id: 'run-2',
    ruleId: 'routine-proof-check',
    ruleName: '每日校稿检查',
    triggerMode: 'schedule',
    ranAt: new Date(Date.now() - 6 * 3600_000).toISOString(),
    outcome: 'no_task',
    resultSummary: '条件不满足：暂无超过 24 小时未确认的设计稿，未生成待办',
  },
  {
    id: 'run-3',
    ruleId: 'routine-ig-custom',
    ruleName: '社媒定制咨询',
    triggerMode: 'manual',
    ranAt: new Date(Date.now() - 26 * 3600_000).toISOString(),
    outcome: 'failed',
    resultSummary: '模拟运行失败：测试渠道令牌未连接（仅供配置预览）',
  },
];
