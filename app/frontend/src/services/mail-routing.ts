import { mailThreadIdFromLocation, mailThreadPath, workspacePaths } from '../config/page-paths.ts';
import { navigateTo } from '../lib/browser-navigation.ts';

export const scheduledFolder = '定时发送';

export const readMailThreadRoute = (): string | null =>
  mailThreadIdFromLocation(location.pathname, location.search);

export const readMailTab = (): string | null =>
  new URLSearchParams(location.search).get('tab') ??
  (readMailThreadRoute()
    ? ((history.state as { mailTab?: string | null } | null)?.mailTab ?? null)
    : null);

export function mailLocation(id?: string | null): string {
  if (id) return mailThreadPath(id);
  const tab = readMailTab();
  return workspacePaths.mail + (tab ? '?' + new URLSearchParams({ tab }) : '');
}

export const enterMailThread = (id: string): void =>
  navigateTo(mailLocation(id), { state: { mailTab: readMailTab() } });
