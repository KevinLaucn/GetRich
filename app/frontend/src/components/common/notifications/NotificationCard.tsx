import { useState, type ComponentPropsWithoutRef, type ComponentType } from 'react';
import { X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { navigateTo } from '@/lib/browser-navigation';
import { NotificationIcon } from './NotificationIcon';
import { NotificationProgress } from './NotificationProgress';
import { formatNotificationAge } from './notification-policy';
import type { ResolvedNotification } from './notification-types';

const TypedButton = Button as ComponentType<
  ComponentPropsWithoutRef<'button'> & { variant?: string; size?: string }
>;

export interface NotificationCardProps {
  notification: ResolvedNotification;
  onDismiss: (id: string) => void;
}

export function NotificationCard({ notification, onDismiss }: NotificationCardProps) {
  const [actionPending, setActionPending] = useState(false);
  const {
    id,
    tone,
    source,
    priority,
    title,
    subtitle,
    description,
    preview,
    href,
    linkLabel,
    action,
    icon,
    email,
    avatarSrc,
    initials,
    channel,
    progress,
    createdAt,
  } = notification;

  const isCritical = priority === 'critical' || (tone === 'error' && notification.duration === Infinity);
  const showProgress = tone === 'progress' || typeof progress === 'number';
  const metaText =
    typeof progress === 'number' && Number.isFinite(progress)
      ? `${Math.max(0, Math.min(100, Math.round(progress)))}%`
      : formatNotificationAge(createdAt);

  const handleActionClick = async () => {
    if (!action || actionPending) return;
    setActionPending(true);
    try {
      await action.onClick();
      if (action.dismissOnAction !== false) {
        onDismiss(id);
      }
    } finally {
      setActionPending(false);
    }
  };

  return (
    <div
      role={isCritical ? 'alert' : 'status'}
      aria-live={isCritical ? 'assertive' : 'polite'}
      data-tone={tone}
      data-source={source}
      className="workspace-notification"
    >
      <NotificationIcon
        tone={tone}
        source={source}
        icon={icon}
        email={email}
        avatarSrc={avatarSrc}
        initials={initials}
        channel={channel}
        title={title}
      />
      <div className="workspace-notification__content">
        <div className="workspace-notification__header">
          <p className="workspace-notification__title">
            {href ? (
              <a
                href={href}
                aria-label={linkLabel || title}
                className="workspace-notification__link-overlay"
                onClick={(event) => {
                  if (
                    event.defaultPrevented ||
                    event.button !== 0 ||
                    event.metaKey ||
                    event.ctrlKey ||
                    event.shiftKey ||
                    event.altKey
                  ) {
                    return;
                  }
                  event.preventDefault();
                  onDismiss(id);
                  navigateTo(href);
                }}
              >
                {title}
              </a>
            ) : (
              title
            )}
          </p>
          <span className="workspace-notification__meta">{metaText}</span>
        </div>
        {subtitle && <p className="workspace-notification__subtitle">{subtitle}</p>}
        {description && <p className="workspace-notification__description">{description}</p>}
        {preview && <p className="workspace-notification__preview">{preview}</p>}
        {showProgress && (
          <NotificationProgress value={progress} variant={source === 'update' ? 'theme' : 'tone'} />
        )}
        {href && linkLabel && (
          <span className="workspace-notification__link-hint" aria-hidden="true">
            {linkLabel}
          </span>
        )}
        {!href && action && (
          <TypedButton
            type="button"
            variant="link"
            size="xs"
            disabled={actionPending}
            className="workspace-notification__action"
            onClick={() => void handleActionClick()}
          >
            {action.label}
          </TypedButton>
        )}
      </div>
      <TypedButton
        type="button"
        variant="ghost"
        size="icon-xs"
        className="workspace-notification__close"
        aria-label="关闭通知"
        onClick={(event) => {
          event.stopPropagation();
          onDismiss(id);
        }}
      >
        <X aria-hidden="true" />
      </TypedButton>
    </div>
  );
}
