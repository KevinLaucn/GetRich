import { isDesktopRuntime } from './platform/index.ts';

const navigationEvent = 'workspace:navigate';

export interface NavigateOptions {
  replace?: boolean;
  state?: unknown;
}

export const readPath = (): string => window.location.pathname;
export const readSearch = (): string => window.location.search;
export const readLocation = (): string => window.location.pathname + window.location.search;
export const readLocationKey = (): string => window.location.pathname + window.location.search;

const navigation = () =>
  (window as Window & { navigation?: { canGoBack: boolean; canGoForward: boolean } }).navigation;

// Older desktop WebViews expose history length but not the current position.
// The entry carries its position across popstate, and only a push cuts off forward history.
let lastPosition = 0;
const position = (): number => window.history.state?.__getrichPosition ?? 0;

export const canGoBack = (): boolean => navigation()?.canGoBack ?? position() > 0;
export const canGoForward = (): boolean => navigation()?.canGoForward ?? position() < lastPosition;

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
  const trackPosition = !navigation() && isDesktopRuntime();
  if (trackPosition && (state === null || typeof state === 'object')) {
    state = { ...state, __getrichPosition: position() + (replace ? 0 : 1) };
  }
  window.history[replace ? 'replaceState' : 'pushState'](state, '', path);
  if (trackPosition && !replace) lastPosition = position();
  window.dispatchEvent(new Event(navigationEvent));
}
