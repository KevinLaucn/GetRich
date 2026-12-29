import {
  contactDetailFromPath,
  isSettingsSubpath,
  isToolPath,
  mailThreadIdFromPath,
  workspacePaths,
} from '../../../contracts/navigation/page-paths.mjs';

export * from '../../../contracts/navigation/page-paths.mjs';

export type WorkspacePathKey = keyof typeof workspacePaths;
export type ContactDetailTab = 'overview' | 'mail' | 'files' | 'tasks';
export interface ContactDetailRouteMatch {
  kind: 'contact' | 'company';
  id: string;
}

export function workspaceRouteKey(path: string): WorkspacePathKey {
  if (isSettingsSubpath(path)) return 'settings';
  if (isToolPath(path)) return 'tools';
  if (mailThreadIdFromPath(path)) return 'mail';
  if (contactDetailFromPath(path)) return 'contacts';
  return (
    (Object.keys(workspacePaths) as WorkspacePathKey[]).find(
      (key) => workspacePaths[key] === path,
    ) ?? 'home'
  );
}
