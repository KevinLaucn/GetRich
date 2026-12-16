import { mailThreadIdFromLocation, mailThreadPath, workspacePaths } from '../../config/page-paths.ts';
import { navigateTo } from '../../lib/browser-navigation.ts';
import { scheduledFolder } from './mail-schedule.ts';

export const readMailThreadRoute = (): string | null =>
  mailThreadIdFromLocation(location.pathname, location.search);

export const readMailTab = (): string | null =>
  new URLSearchParams(location.search).get('tab') ??
  (readMailThreadRoute()
    ? ((history.state as { mailTab?: string | null } | null)?.mailTab ?? null)
    : null);

export const defaultMailFolder = '所有邮件';

export const isClassifiedMailFolder = (name: string) => name === '重要' || name === '其他';
export const isInboxMailFolder = (name: string) =>
  name === defaultMailFolder || isClassifiedMailFolder(name);
export const supportsInboxClassification = (provider?: string | null) =>
  ['google', 'gmail'].includes(provider?.trim().toLowerCase() ?? '');

export type MailFolderRouteTuple = [string, string | undefined, string];

export const mailFolderRoutes: MailFolderRouteTuple[] = [
  ['重要', 'important', 'important'],
  ['其他', 'other', 'other'],
  ['收藏', 'starred', 'starred'],
  ['草稿', undefined, 'drafts'],
  ['已发送', 'sent', 'sent'],
  [scheduledFolder, undefined, 'scheduled'],
  ['提醒', undefined, 'reminders'],
  ['所有邮件', 'inbox', 'all'],
  ['已归档', 'archive', 'archive'],
  ['垃圾邮件', 'junk', 'junk'],
  ['废纸篓', 'trash', 'trash'],
];

export const isPlannedMailFolder = (slug: string): boolean =>
  slug === 'scheduled' || slug === 'reminders';

const folderToSlug = new Map(mailFolderRoutes.map(([name, , slug]) => [name, slug]));
const slugToFolder = new Map(
  mailFolderRoutes.map(([name, liveView, slug]) => [slug, { name, liveView, slug }]),
);

export function readMailFolderFromUrl({ onlyLive = false }: { onlyLive?: boolean } = {}): string {
  if (typeof window === 'undefined') return defaultMailFolder;
  const slug = readMailTab();
  const match = slug ? slugToFolder.get(slug) : null;
  if (!match || isPlannedMailFolder(match.slug) || (onlyLive && !match.liveView && match.slug !== 'drafts'))
    return defaultMailFolder;
  return match.name;
}

export function writeMailFolderToUrl(
  name: string,
  { replace = false }: { replace?: boolean } = {},
): void {
  if (typeof window === 'undefined') return;
  const slug = folderToSlug.get(name);
  if (slug && isPlannedMailFolder(slug)) return;
  navigateTo(workspacePaths.mail + (slug ? '?' + new URLSearchParams({ tab: slug }) : ''), {
    replace,
  });
}

export function mailLocation(id?: string | null): string {
  if (id) return mailThreadPath(id);
  const tab = readMailTab();
  return workspacePaths.mail + (tab ? '?' + new URLSearchParams({ tab }) : '');
}

export const enterMailThread = (id: string): void =>
  navigateTo(mailLocation(id), { state: { mailTab: readMailTab() } });

export function openMailWindow(id: string): boolean {
  const popup = window.open('about:blank', '_blank', 'popup,width=1120,height=780');
  if (!popup) return false;
  // Keep the same-tab preview session on open, but detach the opener
  // before navigating; this is not a public sharing link.
  popup.opener = null;
  popup.location.replace(new URL(mailLocation(id), window.location.origin).href);
  return true;
}
