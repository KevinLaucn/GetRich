import {
  Activity,
  Bell,
  Bug,
  Database,
  Mail,
  MessagesSquare,
  Plug,
  Shield,
  Tags,
  Truck,
  UserRound,
  UsersRound,
} from 'lucide-react';
import { workspacePaths } from '../../config/page-paths.js';

export const defaultSettingsSection = 'account';

export const settingsGroups = [
  {
    title: '个人',
    sections: [
      {
        id: 'account',
        name: '账号',
        icon: UserRound,
        keywords:
          '个人资料 头像 全名 邮箱 时区 语言 字体 鸿蒙 主题 光暗模式 着陆页 外观 界面偏好 掌柜助手',
      },
      {
        id: 'security',
        name: '安全',
        icon: Shield,
        keywords: '登录 退出 密码 两步验证 会话 设备',
      },
      { id: 'notifications', name: '通知', icon: Bell, keywords: '提醒 消息 未读 免打扰 推送' },
    ],
  },
  {
    title: '应用',
    sections: [
      {
        id: 'mail',
        name: '邮件',
        icon: Mail,
        keywords: '写信 回复 发件偏好 签名 默认发件人 邮件功能',
      },
      {
        id: 'chat',
        name: '网站消息',
        icon: MessagesSquare,
        keywords: '聊天 Chat 渠道 实时聊天 聊天小部件 回复偏好',
      },
    ],
  },
  {
    title: '工作区',
    sections: [
      {
        id: 'crm',
        name: 'CRM',
        icon: UsersRound,
        keywords: '客户 联系人 公司 来源 拖拽 排序 公海 ETSY INS WhatsApp',
      },
      { id: 'labels', name: '标签', icon: Tags, keywords: '全局标签 分类 邮件标签 Chat 会话' },
    ],
  },
  {
    title: '集成',
    sections: [
      { id: 'shipping', name: '物流连接', icon: Truck, keywords: '物流 快递 FedEx UPS 运单' },
      {
        id: 'connections',
        name: '集成目录',
        icon: Plug,
        keywords:
          '数据连接 邮箱连接 邮件 Gmail Outlook Foxmail IMAP SMTP Nylas Etsy Amazon 独立站 访客 统计',
      },
    ],
  },
  {
    title: '开发者',
    sections: [
      {
        id: 'data-source',
        name: '数据来源',
        icon: Database,
        keywords: '邮件 示例 模拟 真实 开发 测试 生产 Mock Nylas',
      },
      { id: 'system', name: '系统状态', icon: Activity, keywords: '运行状态 服务健康' },
      { id: 'debug', name: '调试日志', icon: Bug, keywords: '调试 日志 错误' },
    ],
  },
];

export const settingsSections = settingsGroups.flatMap(({ sections }) => sections);

export const settingsSectionPath = (id) => `${workspacePaths.settings}/${id}`;

export function movedSettingsPath(path) {
  return path === settingsSectionPath('appearance') ? settingsSectionPath('account') : null;
}

export function settingsSectionFromPath(path) {
  return settingsSections.find(({ id }) => path === settingsSectionPath(id))?.id ?? null;
}

export function filterSettingsGroups(query) {
  const words = query.normalize('NFKC').toLowerCase().trim().split(/\s+/).filter(Boolean);
  return settingsGroups
    .map(({ title, sections }) => ({
      title,
      sections: sections.filter(({ name, keywords }) => {
        const searchable = `${title} ${name} ${keywords}`.toLowerCase();
        return words.every((word) => searchable.includes(word));
      }),
    }))
    .filter(({ sections }) => sections.length);
}
