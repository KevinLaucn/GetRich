import {
  AlarmClock,
  Braces,
  CodeXml,
  FileCode2,
  GitBranch,
  Globe,
  Mail,
  MessagesSquare,
  MousePointer2,
  Reply,
  Send,
  Sparkles,
  SquareCheckBig,
  Timer,
  Webhook,
  type LucideIcon,
} from 'lucide-react';
import { chatChannelNames } from '@/config/chat-channels';
import type { ChatChannel, RoutineNode, RoutineTrigger } from '@/generated/api/types.gen';

export interface Choice {
  title: string;
  description: string;
  icon: LucideIcon;
  tone: string;
}

export const triggers = {
  mail: {
    title: '收到新邮件',
    description: '新邮件进入收件箱时触发',
    icon: Mail,
    tone: 'text-info',
  },
  chat: {
    title: '收到聊天消息',
    description: '按渠道接收客户发来的新消息',
    icon: MessagesSquare,
    tone: 'text-success',
  },
  webhook: {
    title: '收到 Webhook',
    description: '接收网站表单或系统推送的数据',
    icon: Webhook,
    tone: 'text-primary',
  },
  schedule: {
    title: '定时触发',
    description: '每天或每周在指定时间运行',
    icon: AlarmClock,
    tone: 'text-destructive',
  },
  manual: {
    title: '手动触发',
    description: '从例行任务列表点击运行',
    icon: MousePointer2,
    tone: 'text-success',
  },
} satisfies Record<RoutineTrigger['kind'], Choice>;

export const actions = {
  ai_agent: {
    title: 'AI 智能体',
    description: '总结、翻译、提取信息或起草回复',
    icon: Sparkles,
    tone: 'text-primary',
  },
  task: {
    title: '创建待办',
    description: '添加到任务工作区并设置提醒',
    icon: SquareCheckBig,
    tone: 'text-success',
  },
  send_mail: {
    title: '发送邮件',
    description: '通过指定 Gmail 邮箱发送纯文本邮件',
    icon: Send,
    tone: 'text-info',
  },
  reply_chat: {
    title: '回复聊天消息',
    description: '回复触发本次运行的原会话',
    icon: Reply,
    tone: 'text-success',
  },
  http: {
    title: 'HTTP 请求',
    description: '向外部 HTTPS 接口发送请求',
    icon: Globe,
    tone: 'text-primary',
  },
  condition: {
    title: '条件分支',
    description: '根据条件选择一条路径',
    icon: GitBranch,
    tone: 'text-warning',
  },
  html: {
    title: '清洗 HTML',
    description: '移除标签，提取正文',
    icon: FileCode2,
    tone: 'text-info',
  },
  script: {
    title: 'JS 脚本',
    description: '用 JavaScript 处理数据并返回结果',
    icon: CodeXml,
    tone: 'text-warning',
  },
  extract: {
    title: '提取字段',
    description: '取出嵌套数据供后续步骤使用',
    icon: Braces,
    tone: 'text-success',
  },
  delay: { title: '等待', description: '延迟指定时间再继续', icon: Timer, tone: 'text-warning' },
} satisfies Record<RoutineNode['kind'], Choice>;

export function isExternalAction(kind: RoutineNode['kind']) {
  return kind === 'send_mail' || kind === 'reply_chat' || kind === 'http' || kind === 'ai_agent';
}

export function externalActionNames(kinds: RoutineNode['kind'][]) {
  return [...new Set(kinds.filter(isExternalAction))]
    .map((kind) =>
      kind === 'ai_agent'
        ? 'AI 智能体（将指令和输入内容发给账号的默认 AI 模型）'
        : actions[kind].title,
    )
    .join('、');
}

export const weekdays = [
  '每天',
  '每周一',
  '每周二',
  '每周三',
  '每周四',
  '每周五',
  '每周六',
  '每周日',
];
export const operators = { contains: '包含', equals: '等于', present: '有值' };

const { web, ...social } = chatChannelNames;
export const chatChannels: Record<ChatChannel | 'all', string> = {
  all: '全部渠道',
  website: web,
  ...social,
};

export function sourceFields(trigger: RoutineTrigger) {
  switch (trigger.kind) {
    case 'mail':
      return 'name（发件人）、senderEmail（邮箱）、subject（主题）、text（摘要，最多 240 字）、sourceAccountId（来源账号 ID）';
    case 'chat':
      return 'name（发送人）、text（消息摘要，最多 240 字）、channel（渠道）、conversationId（会话 ID）、sourceAccountId（来源账号 ID）';
    case 'schedule':
      return 'date（执行日期）';
    case 'webhook':
      return 'Webhook 请求中的 JSON 字段';
    case 'manual':
      return '手动运行时填写的 JSON 字段';
  }
}

export function caption(trigger: RoutineTrigger, node?: RoutineNode): string {
  if (!node) {
    if (trigger.kind === 'chat') return chatChannels[trigger.channel ?? 'all'];
    return trigger.kind === 'schedule'
      ? weekdays[trigger.weekday ?? 0] + ' ' + trigger.time
      : triggers[trigger.kind].description;
  }
  switch (node.kind) {
    case 'ai_agent':
      return node.instruction?.trim() || '填写指令和输入内容';
    case 'send_mail':
      return node.to || '设置发件人与收件人';
    case 'reply_chat':
      return '回复原会话';
    case 'http':
      return node.url ? (node.method ?? 'GET') + ' · ' + node.url : '配置 HTTPS 地址';
    case 'script':
      return node.code?.trim() ? '返回 → ' + node.output : '填写 JavaScript';
    case 'task':
      return node.title || '填写待办标题';
    case 'delay':
      return node.minutes + ' 分钟';
    case 'condition':
      return [node.field, operators[node.operator ?? 'present'], node.value].join(' ');
    case 'extract':
    case 'html':
      return node.field + ' → ' + node.output;
  }
}
