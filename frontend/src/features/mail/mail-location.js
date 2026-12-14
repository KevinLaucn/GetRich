import { mailThreadIdFromLocation, mailThreadPath, workspacePaths } from '../../config/page-paths.js';
import { navigateTo } from '../../lib/browser-navigation.js';
import { scheduledFolder } from './mail-schedule.js';

export const readMailThreadRoute = () => mailThreadIdFromLocation(location.pathname, location.search);
export const readMailTab = () => new URLSearchParams(location.search).get('tab') ??
  (readMailThreadRoute() ? history.state?.mailTab : null);

export const defaultMailFolder = '收件箱';

export const mailFolderRoutes = [
  ['收件箱', 'inbox', 'inbox'],
  ['未读', 'unread', 'unread'],
  ['收藏', 'starred', 'starred'],
  ['草稿', undefined, 'drafts'],
  ['已发送', 'sent', 'sent'],
  [scheduledFolder, undefined, 'scheduled'],
  ['提醒', undefined, 'reminders'],
  ['所有邮件', 'all', 'all'],
  ['已归档', 'archive', 'archive'],
  ['共享', undefined, 'shared'],
  ['垃圾邮件', 'junk', 'junk'],
  ['废纸篓', 'trash', 'trash'],
];

const folderToSlug = new Map(mailFolderRoutes.map(([name, , slug]) => [name, slug]));
const slugToFolder = new Map(
  mailFolderRoutes.map(([name, liveView, slug]) => [slug, { name, liveView }]),
);

export function readMailFolderFromUrl({ onlyLive = false } = {}) {
  if (typeof window === 'undefined') return defaultMailFolder;
  const slug = readMailTab();
  const match = slug ? slugToFolder.get(slug) : null;
  if (!match || (onlyLive && !match.liveView)) return defaultMailFolder;
  return match.name;
}

export function writeMailFolderToUrl(name, { replace = false } = {}) {
  if (typeof window === 'undefined') return;
  const slug = folderToSlug.get(name);
  navigateTo(workspacePaths.mail + (slug ? '?' + new URLSearchParams({ tab: slug }) : ''), { replace });
}

export function mailLocation(id) {
  if (id) return mailThreadPath(id);
  const tab = readMailTab();
  return workspacePaths.mail + (tab ? '?' + new URLSearchParams({ tab }) : '');
}
export const enterMailThread = (id) => navigateTo(mailLocation(id), { state: { mailTab: readMailTab() } });

export function openMailWindow(id) {
  const popup = window.open('about:blank', '_blank', 'popup,width=1120,height=780');
  if (!popup) return false;
  // Keep the same-tab preview session on open, but detach the opener
  // before navigating; this is not a public sharing link.
  popup.opener = null;
  popup.location.replace(new URL(mailLocation(id), window.location.origin));
  return true;
}
