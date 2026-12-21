import { createElement } from 'react';
import { toast } from 'sonner';
import { NotificationCard } from './NotificationCard';
import {
  NOTIFICATION_INTERACTION_POLICY,
  PRIORITY_RANK,
  resolveNotificationDuration,
  resolveNotificationPriority,
} from './notification-policy';
import type {
  NotificationInput,
  NotificationTone,
  ResolvedNotification,
} from './notification-types';

const activeNotifications = new Map<string, ResolvedNotification>();
const recentDedupeAt = new Map<string, number>();
const pendingLoadingTimers = new Map<string, ReturnType<typeof setTimeout>>();
const pendingFinishTimers = new Map<string, ReturnType<typeof setTimeout>>();
let currentScopeKey = '';
let sequence = 0;

function isTerminalTone(tone: NotificationTone): boolean {
  return tone === 'success' || tone === 'error' || tone === 'warning';
}

function isProgressTone(tone: NotificationTone): boolean {
  return tone === 'loading' || tone === 'progress';
}

function clearTimers(id: string): void {
  const loadingTimer = pendingLoadingTimers.get(id);
  if (loadingTimer !== undefined) {
    clearTimeout(loadingTimer);
    pendingLoadingTimers.delete(id);
  }
  const finishTimer = pendingFinishTimers.get(id);
  if (finishTimer !== undefined) {
    clearTimeout(finishTimer);
    pendingFinishTimers.delete(id);
  }
}

function nextNotificationId(input: NotificationInput): string {
  if (input.id) return input.id;
  if (input.dedupeKey) return input.dedupeKey;
  sequence += 1;
  return `workspace-notification-${sequence}`;
}

function renderToast(resolved: ResolvedNotification): string {
  const dismiss = (targetId: string) => {
    clearTimers(targetId);
    activeNotifications.delete(targetId);
    toast.dismiss(targetId);
  };

  toast.custom(() => createElement(NotificationCard, { notification: resolved, onDismiss: dismiss }), {
    id: resolved.id,
    duration: resolved.duration,
    onDismiss: () => {
      clearTimers(resolved.id);
      activeNotifications.delete(resolved.id);
    },
    onAutoClose: () => {
      clearTimers(resolved.id);
      activeNotifications.delete(resolved.id);
    },
  });

  return resolved.id;
}

function resolveInput(
  input: NotificationInput,
  previous?: ResolvedNotification,
): ResolvedNotification {
  const id = previous?.id ?? nextNotificationId(input);
  const tone: NotificationTone = input.tone ?? previous?.tone ?? 'default';
  const duration = resolveNotificationDuration(input.event, tone, input.duration);
  const priority = resolveNotificationPriority(tone, input.priority ?? previous?.priority);

  return {
    ...previous,
    ...input,
    id,
    tone,
    priority,
    duration,
    scopeKey: input.scopeKey ?? previous?.scopeKey ?? currentScopeKey,
    createdAt: input.createdAt ?? previous?.createdAt ?? Date.now(),
    shownAt: previous?.shownAt ?? Date.now(),
  };
}

function enforceVisibleSlots(incoming: ResolvedNotification, isUpdate: boolean): void {
  if (isUpdate) return;
  if (incoming.duration === Infinity) {
    const persistent = [...activeNotifications.values()].filter(
      (item) => item.duration === Infinity && item.id !== incoming.id,
    );
    if (persistent.length >= NOTIFICATION_INTERACTION_POLICY.maxPersistentVisible) {
      const evict = persistent.find(
        (item) => PRIORITY_RANK[item.priority] <= PRIORITY_RANK[incoming.priority],
      );
      if (evict) {
        clearTimers(evict.id);
        activeNotifications.delete(evict.id);
        toast.dismiss(evict.id);
      }
    }
  }
  if (activeNotifications.size >= NOTIFICATION_INTERACTION_POLICY.maxVisible) {
    const hasCritical = [...activeNotifications.values()].some(
      (item) => item.priority === 'critical' || item.duration === Infinity,
    );
    if (hasCritical && PRIORITY_RANK[incoming.priority] < PRIORITY_RANK.high) {
      const oldestDisposable = [...activeNotifications.values()].find(
        (item) => item.priority !== 'critical' && item.duration !== Infinity,
      );
      if (oldestDisposable) {
        clearTimers(oldestDisposable.id);
        activeNotifications.delete(oldestDisposable.id);
        toast.dismiss(oldestDisposable.id);
      }
    }
  }
}

function emitWithTone(
  tone: NotificationTone,
  input: Omit<NotificationInput, 'tone'> & { tone?: NotificationTone },
): string {
  return notify.show({ ...input, tone: input.tone ?? tone });
}

export const notify = {
  setScope(scopeKey: string): void {
    if (scopeKey === currentScopeKey) return;
    const prevScope = currentScopeKey;
    currentScopeKey = scopeKey;
    notify.clearScope(prevScope);
  },

  clearScope(scopeKey: string): void {
    for (const [id, item] of activeNotifications.entries()) {
      if (item.scopeKey === scopeKey) {
        clearTimers(id);
        activeNotifications.delete(id);
        toast.dismiss(id);
      }
    }
  },

  show(input: NotificationInput): string {
    const now = Date.now();
    if (input.scopeKey && currentScopeKey && input.scopeKey !== currentScopeKey) {
      return input.id ?? input.dedupeKey ?? '';
    }
    const key = input.id ?? input.dedupeKey;
    const previous = key ? activeNotifications.get(key) : undefined;

    if (
      previous?.sequence !== undefined &&
      input.sequence !== undefined &&
      input.sequence < previous.sequence
    ) {
      return previous.id;
    }

    const nextTone: NotificationTone = input.tone ?? previous?.tone ?? 'default';
    if (previous && isTerminalTone(previous.tone) && isProgressTone(nextTone)) {
      if (input.sequence === undefined || previous.sequence === undefined || input.sequence <= previous.sequence) {
        return previous.id;
      }
    }

    if (!input.id && input.dedupeKey && !previous) {
      const last = recentDedupeAt.get(input.dedupeKey);
      if (last !== undefined && now - last < NOTIFICATION_INTERACTION_POLICY.transientDedupeWindowMs) {
        return input.dedupeKey;
      }
      recentDedupeAt.set(input.dedupeKey, now);
      if (recentDedupeAt.size > 128) {
        for (const [k, ts] of recentDedupeAt.entries()) {
          if (now - ts >= NOTIFICATION_INTERACTION_POLICY.transientDedupeWindowMs) {
            recentDedupeAt.delete(k);
          }
        }
      }
    }

    const resolved = resolveInput(input, previous);
    clearTimers(resolved.id);

    if (
      !previous &&
      isProgressTone(resolved.tone) &&
      typeof input.loadingDelayMs === 'number' &&
      input.loadingDelayMs > 0
    ) {
      const timer = setTimeout(() => {
        pendingLoadingTimers.delete(resolved.id);
        if (resolved.scopeKey && currentScopeKey && resolved.scopeKey !== currentScopeKey) return;
        const stamped = { ...resolved, shownAt: Date.now() };
        enforceVisibleSlots(stamped, false);
        activeNotifications.set(stamped.id, stamped);
        renderToast(stamped);
      }, input.loadingDelayMs);
      pendingLoadingTimers.set(resolved.id, timer);
      return resolved.id;
    }

    enforceVisibleSlots(resolved, Boolean(previous));
    activeNotifications.set(resolved.id, resolved);
    return renderToast(resolved);
  },

  success(input: Omit<NotificationInput, 'tone'> & { tone?: NotificationTone }): string {
    return emitWithTone('success', input);
  },

  error(input: Omit<NotificationInput, 'tone'> & { tone?: NotificationTone }): string {
    return emitWithTone('error', input);
  },

  warning(input: Omit<NotificationInput, 'tone'> & { tone?: NotificationTone }): string {
    return emitWithTone('warning', input);
  },

  info(input: Omit<NotificationInput, 'tone'> & { tone?: NotificationTone }): string {
    return emitWithTone('info', input);
  },

  loading(input: Omit<NotificationInput, 'tone'> & { tone?: NotificationTone }): string {
    return emitWithTone('loading', input);
  },

  progress(input: Omit<NotificationInput, 'tone'> & { tone?: NotificationTone }): string {
    return emitWithTone('progress', input);
  },

  update(id: string, input: Partial<NotificationInput>): string {
    const pendingTimer = pendingLoadingTimers.get(id);
    if (pendingTimer !== undefined) {
      clearTimeout(pendingTimer);
      pendingLoadingTimers.delete(id);
      return notify.show({ ...input, id, loadingDelayMs: 0 } as NotificationInput);
    }

    const previous = activeNotifications.get(id);
    if (
      previous &&
      isProgressTone(previous.tone) &&
      input.tone &&
      isTerminalTone(input.tone) &&
      input.tone !== 'error' &&
      input.priority !== 'critical' &&
      previous.shownAt !== undefined
    ) {
      const elapsed = Date.now() - previous.shownAt;
      const remaining = NOTIFICATION_INTERACTION_POLICY.loadingMinVisibleMs - elapsed;
      if (remaining > 0) {
        const existingFinish = pendingFinishTimers.get(id);
        if (existingFinish !== undefined) clearTimeout(existingFinish);
        const timer = setTimeout(() => {
          pendingFinishTimers.delete(id);
          const latestPrev = activeNotifications.get(id);
          if (!latestPrev) return;
          const resolved = resolveInput({ ...latestPrev, ...input, id } as NotificationInput, latestPrev);
          activeNotifications.set(resolved.id, resolved);
          renderToast(resolved);
        }, remaining);
        pendingFinishTimers.set(id, timer);
        return id;
      }
    }

    return notify.show({ ...previous, ...input, id } as NotificationInput);
  },

  dismiss(id?: string): void {
    if (id) {
      clearTimers(id);
      activeNotifications.delete(id);
      toast.dismiss(id);
    } else {
      for (const key of [...pendingLoadingTimers.keys(), ...pendingFinishTimers.keys()]) {
        clearTimers(key);
      }
      activeNotifications.clear();
      toast.dismiss();
    }
  },
};
