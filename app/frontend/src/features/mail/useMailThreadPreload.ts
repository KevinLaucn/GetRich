import { useCallback, useEffect, useRef, type FocusEvent, type PointerEvent, type RefObject } from 'react';
import { appQueryClient, cachePolicies, getActiveCacheScopeKey, getMemoryCacheScope } from '@/lib/query-client';
import { mailThreadQuery, mailThreadRevision, type MailThreadRevision } from './mail-read-queries';

const INTENT_DWELL_MS = 180;
const IDLE_QUIET_MS = 1000;
const MAX_ATTEMPTS_PER_MINUTE = 8;
const MAX_IDLE_PER_MINUTE = 4;
const RATE_WINDOW_MS = 60_000;

type Thread = MailThreadRevision & { id: string };
type Priority = 'intent' | 'idle';
type PreloadKey = ReturnType<typeof mailThreadQuery>['queryKey'];

const rowSelector = 'button[data-mail-row-key]';

function targetRow(target: EventTarget | null): HTMLElement | null {
  return target instanceof Element ? target.closest<HTMLElement>(rowSelector) : null;
}

function suitablyOnline(): boolean {
  const { connection } = navigator as Navigator & {
    connection?: { saveData?: boolean; effectiveType?: string };
  };
  return navigator.onLine && document.visibilityState === 'visible' &&
    !connection?.saveData && !['slow-2g', '2g', '3g'].includes(connection?.effectiveType ?? '');
}

// Budgets are shared across folders; opening and closing a pane must not
// reset the limit. Only identifiers already present in query keys are kept.
let budgetScope = '';
const attempts = new Map<string, { time: number; priority: Priority }>();
const prefetchedIds = new Set<string>();
let prefetchAttempts = 0;
let prefetchHits = 0;

export function recordMailPrefetchHit(threadId: string): void {
  if (prefetchedIds.delete(threadId)) {
    prefetchHits += 1;
  }
}

export function getMailPrefetchStats(): { attempts: number; hits: number; wasteRate: number } {
  const wasteRate = prefetchAttempts > 0 ? (prefetchAttempts - prefetchHits) / prefetchAttempts : 0;
  return { attempts: prefetchAttempts, hits: prefetchHits, wasteRate };
}

function consume(scope: string, key: PreloadKey, priority: Priority): boolean {
  if (scope !== budgetScope) {
    budgetScope = scope;
    attempts.clear();
    prefetchedIds.clear();
    prefetchAttempts = 0;
    prefetchHits = 0;
  }
  const now = Date.now();
  for (const [id, attempt] of attempts) {
    if (now - attempt.time >= RATE_WINDOW_MS) attempts.delete(id);
  }
  const id = JSON.stringify(key);
  if (attempts.has(id) || attempts.size >= MAX_ATTEMPTS_PER_MINUTE) return false;
  if (
    priority === 'idle' &&
    prefetchAttempts >= 8 &&
    (prefetchAttempts - prefetchHits) / prefetchAttempts > 0.75
  ) {
    return false;
  }
  if (priority === 'idle' &&
      [...attempts.values()].filter((attempt) => attempt.priority === 'idle').length >= MAX_IDLE_PER_MINUTE) {
    return false;
  }
  attempts.set(id, { time: now, priority });
  prefetchAttempts += 1;
  const threadKey = key[3];
  if (typeof threadKey === 'string') prefetchedIds.add(threadKey);
  return true;
}

export function useMailThreadPreload({
  enabled,
  scope,
  account,
  rows,
  list,
}: {
  enabled: boolean;
  scope: string;
  account: string;
  rows: readonly Thread[];
  list: RefObject<HTMLDivElement | null>;
}) {
  const pending = useRef<{
    key: PreloadKey;
    id: string;
    priority: Priority;
  } | null>(null);
  const intentTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const idleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const idleCallback = useRef<number | undefined>(undefined);
  const focused = useRef<string | undefined>(undefined);
  const hovered = useRef<string | undefined>(undefined);
  const rowsRef = useRef(rows);
  rowsRef.current = rows;

  const cancelIdleTimer = useCallback(() => {
    clearTimeout(idleTimer.current);
    if (idleCallback.current !== undefined) window.cancelIdleCallback(idleCallback.current);
    idleCallback.current = undefined;
  }, []);

  const cancelPending = useCallback(() => {
    const preload = pending.current;
    pending.current = null;
    if (!preload) return;
    const query = appQueryClient.getQueryCache().find({ queryKey: preload.key, exact: true });
    if (!query?.getObserversCount()) {
      void appQueryClient.cancelQueries({ queryKey: preload.key, exact: true });
    }
  }, []);

  const cancel = useCallback(() => {
    clearTimeout(intentTimer.current);
    cancelIdleTimer();
    cancelPending();
  }, [cancelIdleTimer, cancelPending]);

  const scheduleIdleRef = useRef<() => void>(() => {});

  const begin = useCallback((id: string, priority: Priority) => {
    if (!enabled || !getActiveCacheScopeKey() || scope !== getMemoryCacheScope() ||
        !suitablyOnline() || pending.current) return false;
    const thread = rowsRef.current.find((row) => row.id === id);
    if (!thread) return false;
    const options = mailThreadQuery(scope, account, id, mailThreadRevision(thread), true);
    const state = appQueryClient.getQueryState(options.queryKey);
    if (state?.fetchStatus === 'fetching' || (state?.data && !state.isInvalidated) ||
        !consume(scope, options.queryKey, priority)) return false;
    const preload = { id, key: options.queryKey, priority };
    pending.current = preload;
    void appQueryClient.prefetchInfiniteQuery({ ...options, ...cachePolicies.mailPreload, pages: 1, retry: false }).finally(() => {
      if (pending.current === preload) pending.current = null;
      if (priority === 'idle' && enabled && !hovered.current && !focused.current && suitablyOnline()) {
        scheduleIdleRef.current();
      }
    });
    return true;
  }, [account, enabled, scope]);

  const scheduleIdle = useCallback(() => {
    cancelIdleTimer();
    if (!enabled || !window.requestIdleCallback) return;
    idleTimer.current = setTimeout(() => {
      idleCallback.current = window.requestIdleCallback((deadline) => {
        idleCallback.current = undefined;
        const pane = list.current;
        if (!pane || deadline.timeRemaining() < 12 || hovered.current || focused.current ||
            !suitablyOnline()) return;
        const { top, bottom } = pane.getBoundingClientRect();
        for (const item of pane.querySelectorAll<HTMLElement>(rowSelector)) {
          const rect = item.getBoundingClientRect();
          if (rect.bottom <= top || rect.top >= bottom) continue;
          const id = item.dataset.mailRowKey;
          // Only one actually visible row per idle callback.
          if (id && begin(id, 'idle')) break;
        }
      });
    }, IDLE_QUIET_MS);
  }, [begin, cancelIdleTimer, enabled, list]);
  scheduleIdleRef.current = scheduleIdle;

  const scheduleIntent = useCallback(() => {
    clearTimeout(intentTimer.current);
    cancelIdleTimer();
    const id = hovered.current ?? focused.current;
    if (pending.current && (pending.current.priority === 'idle' || pending.current.id !== id)) {
      cancelPending();
    }
    if (!id) {
      scheduleIdle();
      return;
    }
    intentTimer.current = setTimeout(() => begin(id, 'intent'), INTENT_DWELL_MS);
  }, [begin, cancelIdleTimer, cancelPending, scheduleIdle]);

  useEffect(() => {
    if (!enabled) return;
    const onAvailability = () => {
      if (!suitablyOnline()) {
        cancel();
        return;
      }
      if (hovered.current || focused.current) scheduleIntent();
      else scheduleIdle();
    };
    document.addEventListener('visibilitychange', onAvailability);
    window.addEventListener('offline', onAvailability);
    window.addEventListener('online', onAvailability);
    scheduleIdle();
    return () => {
      cancel();
      hovered.current = undefined;
      focused.current = undefined;
      document.removeEventListener('visibilitychange', onAvailability);
      window.removeEventListener('offline', onAvailability);
      window.removeEventListener('online', onAvailability);
    };
  }, [enabled, cancel, scheduleIdle, scheduleIntent]);
  useEffect(() => {
    const current = pending.current;
    if (current) {
      const row = rows.find(({ id }) => id === current.id);
      if (!row || current.key.at(-1) !== mailThreadRevision(row)) cancelPending();
    }
    scheduleIdle();
  }, [rows, cancelPending, scheduleIdle]);

  return {
    // Cancel the low-priority flight before navigation. A completed warm page
    // stays in the shared query; a miss cannot replace the foreground read.
    cancel,
    scheduleIdle,
    onPointerOver(event: PointerEvent<HTMLDivElement>) {
      if (event.pointerType !== 'mouse' && event.pointerType !== 'pen') return;
      const row = targetRow(event.target);
      if (row === targetRow(event.relatedTarget)) return;
      hovered.current = row?.dataset.mailRowKey;
      scheduleIntent();
    },
    onPointerOut(event: PointerEvent<HTMLDivElement>) {
      if (event.pointerType !== 'mouse' && event.pointerType !== 'pen') return;
      const row = targetRow(event.target);
      if (!row || row === targetRow(event.relatedTarget)) return;
      hovered.current = undefined;
      scheduleIntent();
    },
    onFocus(event: FocusEvent<HTMLDivElement>) {
      const row = targetRow(event.target);
      if (!row || row === targetRow(event.relatedTarget)) return;
      focused.current = row.dataset.mailRowKey;
      scheduleIntent();
    },
    onBlur(event: FocusEvent<HTMLDivElement>) {
      const row = targetRow(event.target);
      if (!row || row === targetRow(event.relatedTarget)) return;
      focused.current = undefined;
      scheduleIntent();
    },
  };
}
