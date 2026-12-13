export const signInPath = '/sign-in';
export const workspacePaths = Object.freeze({
  home: '/home',
  quotes: '/quotes',
  mail: '/mail',
  chat: '/chat',
  contacts: '/contacts',
  settings: '/settings',
});

export function isSettingsSubpath(path) {
  return /^\/settings\/[a-z][a-z-]*$/.test(path);
}

// Keep the static server's HTML fallback scoped to app pages, never assets or APIs.
export function isAppPagePath(path) {
  return (
    path === '/' ||
    path === signInPath ||
    Object.values(workspacePaths).includes(path) ||
    isSettingsSubpath(path)
  );
}
