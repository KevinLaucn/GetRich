import { createElement } from 'react';
import { toast } from 'sonner';
import { NotificationCard } from './NotificationCard';
import {
  NOTIFICATION_INTERACTION_POLICY,
  PRIORITY_RANK,
  resolveNotificationDuration,
  resolveNotificationPriority,
  resolveNotificationPlacement,
} from './notification-policy';
import type {
  NotificationInput,
  NotificationTone,
  ResolvedNotification,
} from './notification-types';

const activeNotifications = new Map<string, ResolvedNotification>();
const recentDedupeAt = new Map<string, number>();
const pendingLoadingTimers = new Map<string, {
  timer: ReturnType<typeof setTimeout>;
  input: NotificationInput;
}>();
const pendingFinishTimers = new Map<string, {
  timer: ReturnType<typeof setTimeout>;
  input: NotificationInput;
}>();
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
    clearTimeout(loadingTimer.timer);
    pendingLoadingTimers.delete(id);
  }
  const finishTimer = pendingFinishTimers.get(id);
  if (finishTimer !== undefined) {
    clearTimeout(finishTimer.timer);
    pendingFinishTimers.delete(id);
  }
}

function nextNotificationId(input: NotificationInput): string {
  if (input.id) return input.id;
  if (input.dedupeKey) return input.dedupeKey;
  sequence += 1;
  return `workspace-notification-${sequence}`;
}

const issueSlot = Symbol('persistent-notification');
type Slot = string | typeof issueSlot;
type Visible = {
  toastId: string;
  notification: ResolvedNotification;
  issues?: ResolvedNotification[];
};

const visible = new Map<Slot, Visible>();
let toastSequence = 0;
let queueTimer: ReturnType<typeof setTimeout> | undefined;
let visibleLimit: number = NOTIFICATION_INTERACTION_POLICY.maxVisible;

export function setNotificationLimit(limit: number) {
  if (limit === visibleLimit) return;
  visibleLimit = limit;
  refreshVisible();
}

function isIssue(item: ResolvedNotification): boolean {
  return item.placement === 'corner' && item.duration === Infinity &&
    (item.tone === 'warning' || item.tone === 'error' || item.priority === 'critical');
}

function renderToast(key: Slot, item: ResolvedNotification, issues?: ResolvedNotification[]) {
  const previous = visible.get(key);
  if (previous?.notification === item && previous.issues?.length === issues?.length &&
      !issues?.some((issue, index) => previous.issues?.[index] !== issue)) return;

  // Reuse the Sonner id only for an in-place update. An exiting toast can still
  // schedule deletion after another task (or account) has reused the business id.
  const toastId = previous?.toastId ?? `workspace-toast-${++toastSequence}`;
  const slot = { toastId, notification: item, issues };
  visible.set(key, slot);
  const forgetIfCurrent = (manual: boolean) => {
    if (visible.get(key) !== slot) return;
    visible.delete(key);
    if (!issues) {
      clearTimers(item.id);
      activeNotifications.delete(item.id);
      if (manual) item.onDismiss?.();
    }
    refreshVisible();
  };
  const onDismiss = (id: string, manual = false) => {
    const expected = issues?.find(issue => issue.id === id) ?? item;
    if (activeNotifications.get(id) !== expected) return;
    notify.dismiss(id);
    if (manual) expected.onDismiss?.();
  };

  toast.custom(() => createElement(NotificationCard, { notification: item, issues, onDismiss }), {
    id: toastId,
    duration: item.expiresAt === undefined ? item.duration : Math.max(1, item.expiresAt - Date.now()),
    position: item.placement === 'top' ? 'top-center' : 'bottom-right',
    dismissible: !issues,
    onDismiss: () => forgetIfCurrent(true),
    onAutoClose: () => forgetIfCurrent(false),
  });
}

// Pending alerts share one slot. Keep their individual ids until the service
// recovers or the user handles them. A sync progress update must not evict them.
function refreshVisible() {
  clearTimeout(queueTimer);
  const now = Date.now();
  // Sonner owns hover/pause while visible. Off-screen time still counts:
  // queued or preempted notices must never receive a second full lifetime.
  for (const [id, item] of activeNotifications) {
    if (!visible.has(id) && item.expiresAt !== undefined && item.expiresAt <= now) {
      clearTimers(id);
      activeNotifications.delete(id);
    }
  }
  const items = [...activeNotifications.values()];
  const issues = items.filter(isIssue);
  const selected = new Map<Slot, ResolvedNotification>();
  const transient = items.filter(item => !isIssue(item));
  for (const placement of ['top', 'corner'] as const) {
    const candidates = transient.filter(item => item.placement === placement);
    const persistent = placement === 'corner' && issues.length > 0 &&
      (visibleLimit > 1 || !candidates.some(item => item.duration !== Infinity) ||
        (issues.some(item => item.event === 'mailSendFailed' || item.priority === 'critical') &&
          !candidates.some(item => item.tone === 'error')));
    if (persistent) selected.set(issueSlot, issues[0]);
    const capacity = visibleLimit - (persistent ? NOTIFICATION_INTERACTION_POLICY.maxPersistentVisible : 0);
    if (capacity === 0) continue;
    // An expiring undo action cannot wait behind ordinary acknowledgments.
    candidates.sort((a, b) => Number(b.undoUntil !== undefined) - Number(a.undoUntil !== undefined) ||
      PRIORITY_RANK[b.priority] - PRIORITY_RANK[a.priority] ||
      Number(a.duration === Infinity) - Number(b.duration === Infinity) ||
      Number(visible.has(b.id)) - Number(visible.has(a.id)));
    const next = candidates.slice(0, capacity);
    // Never starve an incoming message behind several long-running jobs.
    if (next.every(item => item.duration === Infinity) && next.at(-1)?.undoUntil === undefined) {
      const finite = candidates.find(item => item.duration !== Infinity);
      if (finite) next[next.length - 1] = finite;
    }
    for (const item of next) selected.set(item.id, item);
  }
  for (const [key, slot] of visible) {
    if (!selected.has(key)) {
      visible.delete(key);
      toast.dismiss(slot.toastId);
    }
  }
  let nearest = Infinity;
  const queued = transient.filter(item => !selected.has(item.id) && item.expiresAt !== undefined);
  // Bound a burst even when every visible notification is paused by the user.
  queued.reverse().sort((a, b) => PRIORITY_RANK[b.priority] - PRIORITY_RANK[a.priority]);
  for (const [index, item] of queued.entries()) {
    if (item.expiresAt === undefined) continue;
    if (index >= NOTIFICATION_INTERACTION_POLICY.maxQueued || item.expiresAt <= now) {
      clearTimers(item.id);
      activeNotifications.delete(item.id);
    } else nearest = Math.min(nearest, item.expiresAt);
  }
  if (nearest !== Infinity) queueTimer = setTimeout(refreshVisible, nearest - now);
  for (const [key, item] of selected) renderToast(key, item, key === issueSlot ? issues : undefined);
}

function resolveInput(
  input: NotificationInput,
  previous?: ResolvedNotification,
): ResolvedNotification {
  const id = previous?.id ?? nextNotificationId(input);
  const tone = input.tone ?? 'default';
  const duration = resolveNotificationDuration(input.event, tone, input.duration);
  const priority = resolveNotificationPriority(tone, input.priority);
  const placement = resolveNotificationPlacement({ ...input, tone, duration, priority });

  return {
    ...input,
    id,
    tone,
    priority,
    duration,
    placement,
    scopeKey: input.scopeKey ?? currentScopeKey,
    createdAt: input.createdAt ?? previous?.createdAt ?? Date.now(),
    shownAt: previous?.shownAt ?? Date.now(),
    expiresAt: Number.isFinite(duration) ? Date.now() + duration : undefined,
  };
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
    notify.clearScope(currentScopeKey);
    currentScopeKey = scopeKey;
  },

  clearScope(scopeKey: string): void {
    if (scopeKey !== currentScopeKey) return;
    notify.dismissWhere(() => true);
    recentDedupeAt.clear();
  },

  has(id: string, event?: NotificationInput['event']): boolean {
    const input = activeNotifications.get(id) ?? pendingLoadingTimers.get(id)?.input;
    return !!input && (event === undefined || event === input.event);
  },

  show(input: NotificationInput): string {
    const now = Date.now();
    if (input.scopeKey !== undefined && input.scopeKey !== currentScopeKey) {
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
      if (input.sequence === undefined || (previous.sequence !== undefined && input.sequence <= previous.sequence)) {
        return previous.id;
      }
    }

    if (!input.id && input.dedupeKey && !previous) {
      const dedupe = JSON.stringify([currentScopeKey, input.dedupeKey]);
      const last = recentDedupeAt.get(dedupe);
      if (last !== undefined && now - last < NOTIFICATION_INTERACTION_POLICY.transientDedupeWindowMs) {
        return input.dedupeKey;
      }
      recentDedupeAt.delete(dedupe);
      recentDedupeAt.set(dedupe, now);
      if (recentDedupeAt.size > 128) {
        for (const [k, ts] of recentDedupeAt.entries()) {
          if (now - ts >= NOTIFICATION_INTERACTION_POLICY.transientDedupeWindowMs) {
            recentDedupeAt.delete(k);
          }
        }
        while (recentDedupeAt.size > 128) {
          const oldest = recentDedupeAt.keys().next().value;
          if (oldest === undefined) break;
          recentDedupeAt.delete(oldest);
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
        if (pendingLoadingTimers.get(resolved.id)?.timer !== timer) return;
        pendingLoadingTimers.delete(resolved.id);
        if (resolved.scopeKey !== currentScopeKey) return;
        const stamped = { ...resolved, shownAt: Date.now() };
        activeNotifications.set(stamped.id, stamped);
        refreshVisible();
      }, input.loadingDelayMs);
      pendingLoadingTimers.set(resolved.id, { timer, input });
      return resolved.id;
    }

    activeNotifications.set(resolved.id, resolved);
    refreshVisible();
    return resolved.id;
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
    if (input.scopeKey !== undefined && input.scopeKey !== currentScopeKey) return id;
    const previous = activeNotifications.get(id);
    const base = previous ?? pendingLoadingTimers.get(id)?.input;
    if (base?.sequence !== undefined && input.sequence !== undefined && input.sequence < base.sequence) {
      return id;
    }
    const changed = (input.event !== undefined && input.event !== base?.event) ||
      (input.tone !== undefined && input.tone !== base?.tone);
    const next: NotificationInput = {
      ...base,
      ...(changed && {
        event: undefined, placement: undefined, duration: undefined, priority: undefined,
        undoUntil: undefined, action: undefined, progress: undefined, onDismiss: undefined,
      }),
      ...input, id, loadingDelayMs: 0,
    };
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
        if (existingFinish !== undefined) clearTimeout(existingFinish.timer);
        const timer = setTimeout(() => {
          if (pendingFinishTimers.get(id)?.timer !== timer) return;
          pendingFinishTimers.delete(id);
          const latestPrev = activeNotifications.get(id);
          if (!latestPrev || latestPrev.scopeKey !== currentScopeKey) return;
          notify.show(next);
        }, remaining);
        pendingFinishTimers.set(id, { timer, input: next });
        return id;
      }
    }

    return notify.show(next);
  },

  dismissWhere(matches: (item: Readonly<NotificationInput> & { id: string }) => boolean): void {
    const ids = new Set<string>();
    for (const item of activeNotifications.values()) if (matches(item)) ids.add(item.id);
    for (const pending of [pendingLoadingTimers, pendingFinishTimers]) {
      for (const [id, { input }] of pending) if (matches({ ...input, id })) ids.add(id);
    }
    if (ids.size === 0) return;
    for (const id of ids) {
      clearTimers(id);
      activeNotifications.delete(id);
    }
    // Remove old content before Sonner starts its asynchronous exit transition.
    for (const slot of visible.values()) {
      if (ids.has(slot.notification.id) || slot.issues?.some(item => ids.has(item.id))) {
        toast.custom(() => createElement('span', { hidden: true }), {
          id: slot.toastId, onDismiss: undefined, onAutoClose: undefined,
        });
      }
    }
    refreshVisible();
  },

  dismiss(id?: string): void {
    if (id) {
      clearTimers(id);
      activeNotifications.delete(id);
    } else {
      for (const key of [...pendingLoadingTimers.keys(), ...pendingFinishTimers.keys()]) {
        clearTimers(key);
      }
      activeNotifications.clear();
    }
    refreshVisible();
  },
};
