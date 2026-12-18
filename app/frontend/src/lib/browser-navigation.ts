const navigationEvent = 'workspace:navigate';

export interface NavigateOptions {
  replace?: boolean;
  state?: unknown;
}

export const readPath = (): string => window.location.pathname;
export const readSearch = (): string => window.location.search;
export const readLocation = (): string => window.location.pathname + window.location.search;
export const readLocationKey = (): string => window.location.pathname + window.location.search;

export function subscribeToPath(notify: () => void): () => void {
  window.addEventListener('popstate', notify);
  window.addEventListener(navigationEvent, notify);
  return () => {
    window.removeEventListener('popstate', notify);
    window.removeEventListener(navigationEvent, notify);
  };
}

export function navigateTo(
  path: string,
  { replace = false, state = null }: NavigateOptions = {},
): void {
  const { pathname, search, hash } = window.location;
  if (path === pathname + search + hash) return;
  window.history[replace ? 'replaceState' : 'pushState'](state, '', path);
  window.dispatchEvent(new Event(navigationEvent));
}
