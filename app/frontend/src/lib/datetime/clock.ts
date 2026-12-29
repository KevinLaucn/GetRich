import { useSyncExternalStore } from 'react';
import { DEFAULT_DATETIME_PREFERENCES } from './core.ts';
import type { DateTimePreferences } from './types.ts';

interface DateTimeSnapshot {
  prefs: DateTimePreferences;
  nowMs: number;
}

let currentPrefs: DateTimePreferences = { ...DEFAULT_DATETIME_PREFERENCES };
let snapshot: DateTimeSnapshot = {
  prefs: currentPrefs,
  nowMs: Math.floor(Date.now() / 60_000) * 60_000,
};

const listeners = new Set<() => void>();
let sharedTimer: ReturnType<typeof setTimeout> | null = null;
let visibilityBound = false;

function emit() {
  snapshot = {
    prefs: currentPrefs,
    nowMs: Math.floor(Date.now() / 60_000) * 60_000,
  };
  for (const listener of listeners) listener();
}

function scheduleNextMinuteTick() {
  if (sharedTimer !== null) clearTimeout(sharedTimer);
  if (listeners.size === 0) {
    sharedTimer = null;
    return;
  }
  const now = Date.now();
  const delay = Math.max(1000, 60_000 - (now % 60_000) + 50);
  sharedTimer = setTimeout(() => {
    emit();
    scheduleNextMinuteTick();
  }, delay);
}

function ensureLifecycleListeners() {
  if (listeners.size > 0 && sharedTimer === null) {
    const currentMinute = Math.floor(Date.now() / 60_000) * 60_000;
    if (snapshot.nowMs !== currentMinute) emit();
    scheduleNextMinuteTick();
  }
  if (!visibilityBound && typeof document !== 'undefined') {
    visibilityBound = true;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        emit();
        scheduleNextMinuteTick();
      }
    });
  }
}

export function getDateTimePreferences(): DateTimePreferences {
  return currentPrefs;
}

export function setDateTimePreferences(patch: Partial<DateTimePreferences>): void {
  const next: DateTimePreferences = {
    locale: patch.locale ?? currentPrefs.locale,
    timeZone: patch.timeZone ?? currentPrefs.timeZone,
    timeFormat: patch.timeFormat ?? currentPrefs.timeFormat,
  };
  if (
    next.locale === currentPrefs.locale &&
    next.timeZone === currentPrefs.timeZone &&
    next.timeFormat === currentPrefs.timeFormat
  ) {
    return;
  }
  currentPrefs = next;
  emit();
}

export function subscribeDateTimeState(listener: () => void): () => void {
  listeners.add(listener);
  ensureLifecycleListeners();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && sharedTimer !== null) {
      clearTimeout(sharedTimer);
      sharedTimer = null;
    }
  };
}

export function useDateTimeState(): DateTimeSnapshot {
  return useSyncExternalStore(
    subscribeDateTimeState,
    () => snapshot,
    () => snapshot,
  );
}
