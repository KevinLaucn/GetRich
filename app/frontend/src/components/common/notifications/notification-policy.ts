import type {
  NotificationInput,
  NotificationPlacement,
  NotificationPriority,
  NotificationTone,
} from './notification-types';

export const NOTIFICATION_DURATION = {
  default: 6000,
  info: 6000,
  success: 3000,
  warning: 10000,
  error: 8000,

  mailReceived: 8000,
  mailOpened: 8000,
  taskReceived: 6000,
  mailSending: Infinity,
  mailSent: 4000,
  mailSendFailed: 15000,

  chatReceived: 8000,

  networkTemporaryError: 8000,
  connectionLost: Infinity,

  authorizationExpiring: 15000,
  authorizationExpired: Infinity,

  systemCriticalError: Infinity,

  syncRunning: Infinity,
  syncCompleted: 4000,
  syncFailed: 12000,

  updateAvailable: 15000,
  updateDownloading: Infinity,
  updateRestartRequired: Infinity,
} as const;

export const NOTIFICATION_POLICY = {
  visibleToasts: 3,
  gap: 12,
  pauseOnHover: true,
} as const;

export const NOTIFICATION_INTERACTION_POLICY = {
  aggregationWindowMs: 3000,
  transientDedupeWindowMs: 2000,
  loadingDelayMs: 300,
  loadingMinVisibleMs: 500,
  maxVisible: 3,
  maxQueued: 6,
  maxPersistentVisible: 1,
} as const;

export type NotificationEvent = keyof typeof NOTIFICATION_DURATION;

export function resolveNotificationPlacement(input: NotificationInput): NotificationPlacement {
  const { tone, event, source, duration, priority, placement } = input;
  if (tone === 'error' || priority === 'critical' || input.href || tone === 'progress' ||
      source === 'sync' || source === 'update' || typeof input.progress === 'number') return 'corner';
  if (event === 'mailSending' && input.undoUntil !== undefined) return 'top';
  if (event && !['default', 'success', 'info', 'warning', 'mailSent', 'mailSending'].includes(event)) {
    return 'corner';
  }
  if (placement) return placement;
  if (event === 'mailSending') return 'top';
  if (duration === Infinity || input.action || input.preview || input.subtitle || tone === 'loading') {
    return 'corner';
  }
  if (event === 'mailSent' || tone === 'success') return 'top';
  return input.description || source === 'chat' || source === 'system' ? 'corner' : 'top';
}

export const PRIORITY_RANK: Record<NotificationPriority, number> = {
  low: 0,
  normal: 1,
  high: 2,
  critical: 3,
};

export function resolveNotificationDuration(
  event: NotificationEvent | undefined,
  tone: NotificationTone,
  explicitDuration?: number,
): number {
  if (typeof explicitDuration === 'number') {
    return explicitDuration;
  }
  if (event && event in NOTIFICATION_DURATION) {
    return NOTIFICATION_DURATION[event];
  }
  switch (tone) {
    case 'success':
      return NOTIFICATION_DURATION.success;
    case 'warning':
      return NOTIFICATION_DURATION.warning;
    case 'error':
      return NOTIFICATION_DURATION.error;
    case 'loading':
    case 'progress':
      return Infinity;
    case 'info':
      return NOTIFICATION_DURATION.info;
    default:
      return NOTIFICATION_DURATION.default;
  }
}

export function resolveNotificationPriority(
  tone: NotificationTone,
  explicitPriority?: NotificationPriority,
): NotificationPriority {
  if (explicitPriority) return explicitPriority;
  switch (tone) {
    case 'error':
      return 'high';
    case 'warning':
      return 'normal';
    case 'loading':
    case 'progress':
      return 'normal';
    default:
      return 'normal';
  }
}

export function formatNotificationAge(createdAt: number, now = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((now - createdAt) / 1000));
  if (diffSec < 60) return '刚刚';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  return `${Math.floor(diffHour / 24)} 天前`;
}
