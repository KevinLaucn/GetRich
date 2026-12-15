import {
  isSettingsSubpath,
  mailThreadIdFromPath,
  workspacePaths,
} from '../../../contracts/navigation/page-paths.mjs';

export * from '../../../contracts/navigation/page-paths.mjs';

export type WorkspacePathKey = keyof typeof workspacePaths;

export function workspaceRouteKey(path: string): WorkspacePathKey {
  if (isSettingsSubpath(path)) return 'settings';
  if (mailThreadIdFromPath(path)) return 'mail';
  return (
    (Object.keys(workspacePaths) as WorkspacePathKey[]).find(
      (key) => workspacePaths[key] === path,
    ) ?? 'home'
  );
}
