import type { ReactElement } from 'react';
import type { LucideIcon } from 'lucide-react';
import { chatTabsForConnectedChannels } from './chat-channels';
import { workspacePaths, workspaceRouteKey } from './page-paths';
import { mailViews } from './mail-views';
import {
  HardDrive,
  LayoutDashboard,
  Mail,
  MessagesSquare,
  UsersRound,
  CheckSquare2,
  Settings,
  ShieldCheck,
  Wrench,
} from 'lucide-react';

export type WorkspaceRoute = keyof typeof workspacePaths;
export type NavItemTuple = readonly [WorkspaceRoute, string, LucideIcon];

export interface StatusRecord {
  status?: string;
}

export interface RailItem {
  id: WorkspaceRoute;
  label: string;
  icon: ReactElement;
}

export const nav: NavItemTuple[] = [
  ['home', '运营总览', LayoutDashboard],
  ['mail', '邮件中心', Mail],
  ['chat', '网站消息', MessagesSquare],
  ['contacts', '客户', UsersRound],
  ['tasks', '任务', CheckSquare2],
  ['vault', '保险库', ShieldCheck],
  ['tools', '工具', Wrench],
  ['webdav', 'WebDAV', HardDrive],
  ['settings', '设置', Settings],
];
export const views: Record<WorkspaceRoute, readonly string[]> = {
  home: ['运营总览'],
  mail: mailViews,
  // The live inbox adapter is provided by the channel integration. Example threads and Zernio authorization are not inbox connections.
  chat: chatTabsForConnectedChannels([]),
  contacts: ['客户'],
  tasks: ['待办', '例行任务'],
  vault: ['保险库'],
  tools: ['工具'],
  webdav: ['WebDAV'],
  settings: ['设置'],
};
export const scopes = {
  contacts: {
    潜在客户: (x: StatusRecord): boolean => x.status === '潜在客户',
    老客户: (x: StatusRecord): boolean => x.status === '老客户',
  },
};
export const title = (route: string): string =>
  nav.find((x) => x[0] === route)?.[1] ?? nav[0][1];
export const isWorkspaceRoute = (key: string): key is WorkspaceRoute =>
  Object.hasOwn(workspacePaths, key);
export const routeFromPath = workspaceRouteKey;

export const RAIL_ITEMS: RailItem[] = nav.map(([id, label, Icon]) => ({
  id,
  label,
  // Match the actual outline of a 15px mail glyph with Lucide stroke 2.
  icon: <Icon className="size-4.5" strokeWidth={2 * 15 / 18} aria-hidden="true" />,
}));

// Optional features (vault, tools, webdav) must be gated consistently in both desktop and Web navigation.
export const availableNav = (
  vaultEnabled: boolean,
  toolsEnabled = false,
  webdavEnabled = false,
) =>
  nav.filter(
    ([route]) =>
      (route !== 'vault' || vaultEnabled) &&
      (route !== 'tools' || toolsEnabled) &&
      (route !== 'webdav' || webdavEnabled),
  );
export const availableRailItems = (
  vaultEnabled: boolean,
  toolsEnabled = false,
  webdavEnabled = false,
) =>
  RAIL_ITEMS.filter(
    ({ id }) =>
      (id !== 'vault' || vaultEnabled) &&
      (id !== 'tools' || toolsEnabled) &&
      (id !== 'webdav' || webdavEnabled),
  );
