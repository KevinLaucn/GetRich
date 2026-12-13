const navigationEvent = 'workspace:navigate';

export const readPath = () => window.location.pathname;

export function subscribeToPath(notify) {
  window.addEventListener('popstate', notify);
  window.addEventListener(navigationEvent, notify);
  return () => {
    window.removeEventListener('popstate', notify);
    window.removeEventListener(navigationEvent, notify);
  };
}

export function navigateTo(path, { replace = false } = {}) {
  const { pathname, search, hash } = window.location;
  if (path === pathname + search + hash) return;
  window.history[replace ? 'replaceState' : 'pushState'](null, '', path);
  window.dispatchEvent(new Event(navigationEvent));
}
