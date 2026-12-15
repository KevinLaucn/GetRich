import {
  isSettingsSubpath,
  mailThreadIdFromPath,
  workspacePaths,
} from '../../../contracts/navigation/page-paths.mjs';

export * from '../../../contracts/navigation/page-paths.mjs';

export function workspaceRouteKey(path) {
  if (isSettingsSubpath(path)) return 'settings';
  if (mailThreadIdFromPath(path)) return 'mail';
  return Object.keys(workspacePaths).find((key) => workspacePaths[key] === path) ?? 'home';
}
