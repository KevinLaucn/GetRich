export const signInPath = '/sign-in';
export const publicDocumentPaths = Object.freeze({
  privacy: '/privacy',
  terms: '/terms',
  dataDeletion: '/data-deletion',
});
export const workspaceRoot = '/app';
export const workspacePaths = Object.freeze({
  home: `${workspaceRoot}/home`,
  mail: `${workspaceRoot}/mail`,
  chat: `${workspaceRoot}/chat`,
  contacts: `${workspaceRoot}/contacts`,
  tasks: `${workspaceRoot}/tasks`,
  tools: `${workspaceRoot}/tools`,
  settings: `${workspaceRoot}/settings`,
});
export const toolPaths = Object.freeze({
  shippingRates: `${workspacePaths.tools}/shipping-rates`,
  webdav: `${workspacePaths.tools}/webdav`,
  vault: `${workspacePaths.tools}/vault`,
});
export const isToolPath = (path) => Object.values(toolPaths).includes(path);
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
const crmIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
export const isCrmRecordId = (id) =>
  typeof id === 'string' && id !== 'company' && crmIdPattern.test(id);
export const contactDetailTabs = Object.freeze(['overview', 'mail', 'files', 'tasks']);
export function normalizeContactDetailTab(tab) {
  return contactDetailTabs.includes(tab) ? tab : 'overview';
}
export function contactDetailPath(id, tab = 'overview', kind = 'contact') {
  if (!isCrmRecordId(id)) return workspacePaths.contacts;
  const base =
    kind === 'company'
      ? `${workspacePaths.contacts}/company/${encodeURIComponent(id)}`
      : `${workspacePaths.contacts}/${encodeURIComponent(id)}`;
  const normalizedTab = normalizeContactDetailTab(tab);
  return normalizedTab === 'overview' ? base : `${base}?tab=${normalizedTab}`;
}
export function contactDetailFromPath(path) {
  const companyPrefix = `${workspacePaths.contacts}/company/`;
  if (path.startsWith(companyPrefix)) {
    const id = decodeURIComponent(path.slice(companyPrefix.length));
    return isCrmRecordId(id) ? { kind: 'company', id } : null;
  }
  const contactPrefix = `${workspacePaths.contacts}/`;
  if (path.startsWith(contactPrefix)) {
    const rest = path.slice(contactPrefix.length);
    if (!rest || rest.includes('/')) return null;
    const id = decodeURIComponent(rest);
    return isCrmRecordId(id) ? { kind: 'contact', id } : null;
  }
  return null;
}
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

const paths = new Set([...Object.values(workspacePaths), ...Object.values(toolPaths)]);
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
      mailThreadIdFromPath(clean) ||
      contactDetailFromPath(clean))
  )
    return clean;
  if (clean.startsWith(workspaceRoot + '/')) return null;
  const prefixed = workspaceRoot + clean;
  return paths.has(prefixed) || isSettingsSubpath(prefixed) || contactDetailFromPath(prefixed)
    ? prefixed
    : null;
}

// Keep the static server's HTML fallback scoped to app pages, never assets or APIs.
export function isAppPagePath(path) {
  return (
    path === '/' ||
    path === signInPath ||
    path === workspaceRoot ||
    paths.has(path) ||
    Boolean(mailThreadIdFromPath(path)) ||
    Boolean(contactDetailFromPath(path)) ||
    isSettingsSubpath(path)
  );
}
