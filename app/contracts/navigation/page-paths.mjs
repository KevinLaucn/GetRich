export const signInPath = '/sign-in';
export const workspaceRoot = '/app';
export const workspacePaths = Object.freeze({
  home: `${workspaceRoot}/home`,
  quotes: `${workspaceRoot}/quotes`,
  mail: `${workspaceRoot}/mail`,
  chat: `${workspaceRoot}/chat`,
  contacts: `${workspaceRoot}/contacts`,
  tasks: `${workspaceRoot}/tasks`,
  settings: `${workspaceRoot}/settings`,
});
export const taskDetailPath = (taskId) =>
  typeof taskId === 'string' && taskId.trim()
    ? `${workspacePaths.tasks}?task=${encodeURIComponent(taskId.trim())}`
    : workspacePaths.tasks;
export function taskIdFromLocation(path, search) {
  if (path !== workspacePaths.tasks) return null;
  const found = new URLSearchParams(search).get('task');
  return found && found.trim() ? found.trim() : null;
}
export const workspaceSettingsPath = (section) => `${workspacePaths.settings}/${section}`;
export const isMailThreadId = (id) =>
  typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id);
export const mailThreadPath = (id) =>
  isMailThreadId(id) ? `${workspacePaths.mail}?thread=${id}` : workspacePaths.mail;
export const mailThreadIdFromPath = (path) => {
  const prefix = workspacePaths.mail + '/';
  const id = path.startsWith(prefix) ? path.slice(prefix.length) : '';
  return isMailThreadId(id) ? id : null;
};
export function mailThreadIdFromLocation(path, search) {
  if (path !== workspacePaths.mail) return mailThreadIdFromPath(path);
  const found = new URLSearchParams(search).get('thread');
  return isMailThreadId(found) ? found : null;
}
export function mailDetailRedirect(path, search) {
  const thread = mailThreadIdFromLocation(path.replace(/\/$/, ''), search);
  if (!thread) return null;
  const target = mailThreadPath(thread);
  return path + search === target ? null : target;
}

const paths = new Set(Object.values(workspacePaths));
const settingsSuffix = /^\/[a-z][a-z-]*$/;

export function isSettingsSubpath(path) {
  return (
    path.startsWith(workspacePaths.settings + '/') &&
    settingsSuffix.test(path.slice(workspacePaths.settings.length))
  );
}

// Redirect old clean URLs and optional trailing slashes, but never API/asset paths.
export function workspaceRedirectPath(path) {
  const clean = path.endsWith('/') ? path.slice(0, -1) : path;
  if (
    clean !== path &&
    (clean === workspaceRoot ||
      paths.has(clean) ||
      isSettingsSubpath(clean) ||
      mailThreadIdFromPath(clean))
  )
    return clean;
  if (clean.startsWith(workspaceRoot + '/')) return null;
  const prefixed = workspaceRoot + clean;
  return paths.has(prefixed) || isSettingsSubpath(prefixed) ? prefixed : null;
}

// Keep the static server's HTML fallback scoped to app pages, never assets or APIs.
export function isAppPagePath(path) {
  return (
    path === '/' ||
    path === signInPath ||
    path === workspaceRoot ||
    paths.has(path) ||
    Boolean(mailThreadIdFromPath(path)) ||
    isSettingsSubpath(path)
  );
}
