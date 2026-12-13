import { chatChannelTabs } from './chat-channels';
import { workspacePaths } from './page-paths';
import { mailViews } from './mail-views';
import {
  LayoutDashboard,
  FileText,
  Mail,
  MessagesSquare,
  UsersRound,
  Settings,
} from 'lucide-react';
export const nav = [
  ['home', '运营总览', LayoutDashboard],
  ['quotes', '询价与报价', FileText],
  ['mail', '邮件中心', Mail],
  ['chat', '网站消息', MessagesSquare],
  ['contacts', '客户', UsersRound],
  ['settings', '设置', Settings],
];
export const views = {
  home: ['经营总览'],
  quotes: ['询价与报价'],
  mail: mailViews,
  chat: chatChannelTabs,
  contacts: ['客户'],
  settings: ['设置'],
};
export const scopes = {
  quotes: { 待报价: (x) => x.status === '待报价', 跟进中: (x) => x.status !== '待报价' },
  contacts: { 潜在客户: (x) => x.status === '潜在客户', 老客户: (x) => x.status === '老客户' },
};
export const title = (route) => nav.find((x) => x[0] === route)?.[1] ?? nav[0][1];
export const isWorkspaceRoute = (key) => Object.hasOwn(workspacePaths, key);
export const routeFromPath = (path) => {
  const key = path.split('/')[1];
  return isWorkspaceRoute(key) ? key : 'home';
};

export const RAIL_ITEMS = nav.map(([id, label, Icon]) => ({
  id,
  label,
  icon: <Icon className="size-4.5" aria-hidden="true" />,
}));
