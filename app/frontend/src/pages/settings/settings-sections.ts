import {
  Activity,
  Bell,
  Bug,
  Database,
  HardDrive,
  Info,
  Mail,
  MessagesSquare,
  Plug,
  RefreshCw,
  Settings2,
  Shield,
  Sparkles,
  Tags,
  UploadCloud,
  UserRound,
  UsersRound,
  Webhook,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import { isDesktopRuntime } from '../../lib/platform/index.ts';
import { workspaceSettingsPath } from '../../config/page-paths.ts';
import { showZernioSettings } from '../../config/integrations/index.ts';

export interface SettingsSectionItem {
  id: string;
  name: string;
  icon: LucideIcon;
  keywords: string;
}

export interface SettingsGroupItem {
  title: string;
  sections: readonly SettingsSectionItem[];
}

export const defaultSettingsSection = 'account';

export const settingsGroups: readonly SettingsGroupItem[] = [
  {
    title: '个人',
    sections: [
      {
        id: 'account',
        name: '账号',
        icon: UserRound,
        keywords:
          '个人资料 头像 全名 邮箱 时区 语言 字体 鸿蒙 苹方 微软雅黑 霞鹜 Noto PingFang YaHei WenKai 主题 光暗模式 着陆页 外观 界面偏好 招财 AI 掌柜助手',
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
        keywords: '写信 回复 发件偏好 签名 默认发件人 邮箱连接 邮箱授权 翻译 自动翻译 手动翻译 Google Translate OpenAI Gmail',
      },
      {
        id: 'chat',
        name: '渠道',
        icon: MessagesSquare,
        keywords: '聊天 Chat 渠道 实时聊天 独立站 Facebook Messenger Instagram Threads WhatsApp Cloud API 消息模板 微信 Bot',
      },
      {
        id: 'ai',
        name: '招财 AI',
        icon: Sparkles,
        keywords: '招财 AI 助手 偏好 模型 回复语言 系统指令 知识库 上下文',
      },
    ],
  },
  {
    title: '工作区',
    sections: [
      { id: 'features', name: '功能管理', icon: Wrench, keywords: '工具 运费查询 WebDAV 文件同步 备份 功能 开启 关闭 实验性 物流 FedEx UPS 云途 发货地' },
      {
        id: 'crm',
        name: '联系人',
        icon: UsersRound,
        keywords: 'CRM 客户 公司 分类 标签 来源 自动同步 手动添加 Etsy Instagram INS WhatsApp',
      },
      { id: 'labels', name: '标签', icon: Tags, keywords: '全局标签 分类 邮件标签 Chat 会话' },
    ],
  },
  {
    title: '集成',
    sections: [
      {
        id: 'connections',
        name: '服务连接',
        icon: Plug,
        keywords: '数据连接 集成目录 电商 物流 快递 FedEx UPS 运单 Etsy Amazon 独立站 访客 统计 社媒' + (showZernioSettings ? ' Zernio' : ''),
      },
      {
        id: 'webhook',
        name: 'Webhook',
        icon: Webhook,
        keywords: 'Webhook 回调 事件推送 订阅 签名密钥',
      },
    ],
  },
  {
    title: '桌面客户端',
    sections: [
      { id: 'desktop-general', name: '常规', icon: Settings2, keywords: '自启动 托盘 窗口 启动' },
      { id: 'desktop-storage', name: '数据与存储', icon: HardDrive, keywords: '安装目录 数据库 SQLite 缓存 备份 清理' },
      { id: 'desktop-sync', name: '本地同步', icon: UploadCloud, keywords: '同步 离线 历史 缓存' },
      { id: 'desktop-updates', name: '软件更新', icon: RefreshCw, keywords: '更新 渠道 Stable Beta 检查更新' },
      { id: 'desktop-about', name: '关于', icon: Info, keywords: '版本 关于 架构 Schema' },
    ],
  },
  {
    title: '开发者',
    sections: [
      {
        id: 'data-source',
        name: '数据来源',
        icon: Database,
        keywords: '邮件 示例 模拟 真实 开发 测试 生产 Mock Gmail',
      },
      { id: 'system', name: '系统状态', icon: Activity, keywords: '运行状态 服务健康 WebDAV R2 存储' },
      { id: 'debug', name: '调试日志', icon: Bug, keywords: '调试 日志 错误' },
    ],
  },
];

export const settingsSections: readonly SettingsSectionItem[] = settingsGroups.flatMap(
  ({ sections }) => sections,
);

export const settingsSectionPath = workspaceSettingsPath;

export function movedSettingsPath(path: string): string | null {
  return path === settingsSectionPath('appearance') ? settingsSectionPath('account') : null;
}

export function settingsSectionFromPath(path: string): string | null {
  return settingsSections.find(({ id }) => path === settingsSectionPath(id))?.id ?? null;
}

export function filterSettingsGroups(query: string): SettingsGroupItem[] {
  const words = query.normalize('NFKC').toLowerCase().trim().split(/\s+/).filter(Boolean);
  const desktop = isDesktopRuntime();
  return settingsGroups
    .filter(({ title }) => desktop || title !== '桌面客户端')
    .map(({ title, sections }) => ({
      title,
      sections: sections.filter(({ name, keywords }) => {
        const searchable = `${title} ${name} ${keywords}`.toLowerCase();
        return words.every((word) => searchable.includes(word));
      }),
    }))
    .filter(({ sections }) => sections.length);
}

const integrationSettingsCategories = {
  gmail: 'social',
  zernio: 'social',
  'wechat-bot': 'social',
  'google-translate': 'tools',
  'openai-codex': 'ai',
} as const;

export function integrationSettingsPath(provider: keyof typeof integrationSettingsCategories): string {
  if (!showZernioSettings && provider === 'zernio') return settingsSectionPath('chat');
  return `${settingsSectionPath('connections')}?category=${integrationSettingsCategories[provider]}&service=${provider}`;
}
