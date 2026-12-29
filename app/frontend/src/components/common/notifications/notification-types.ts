import type { ReactNode } from 'react';
import type { NotificationEvent } from './notification-policy';

export type NotificationTone =
  | 'default'
  | 'info'
  | 'success'
  | 'warning'
  | 'error'
  | 'loading'
  | 'progress';

export type NotificationSource =
  | 'mail'
  | 'chat'
  | 'crm'
  | 'order'
  | 'system'
  | 'sync'
  | 'update';

export type NotificationPriority = 'low' | 'normal' | 'high' | 'critical';
export type NotificationPlacement = 'top' | 'corner';

export interface NotificationAction {
  label: ReactNode;
  onClick: () => void | Promise<void>;
  dismissOnAction?: boolean;
}

export interface NotificationInput {
  id?: string;
  event?: NotificationEvent;
  source?: NotificationSource;
  tone?: NotificationTone;
  priority?: NotificationPriority;
  duration?: number;
  placement?: NotificationPlacement;
  /** Absolute server-provided deadline in Unix milliseconds. Never extended by hovering. */
  undoUntil?: number;

  title?: string;
  subtitle?: ReactNode;
  description?: ReactNode;
  preview?: ReactNode;

  href?: string;
  linkLabel?: string;
  action?: NotificationAction;
  /** User-initiated close or swipe only, excluding timeout, navigation and programmatic cleanup. */
  onDismiss?: () => void;

  icon?: ReactNode;
  email?: string;
  avatarSrc?: string | null;
  initials?: string;
  channel?: string;

  /** Determinate progress (0..100) or undefined for indeterminate when tone === 'progress'. */
  progress?: number;

  dedupeKey?: string;
  sequence?: number;
  scopeKey?: string;
  loadingDelayMs?: number;
  createdAt?: number;
}

export interface ResolvedNotification extends NotificationInput {
  id: string;
  tone: NotificationTone;
  priority: NotificationPriority;
  duration: number;
  placement: NotificationPlacement;
  createdAt: number;
  shownAt?: number;
  expiresAt?: number;
}
