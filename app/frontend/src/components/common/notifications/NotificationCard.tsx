import { useEffect, useState, type ComponentPropsWithoutRef, type ComponentType } from 'react';
import { ChevronDown, TriangleAlert, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/common/Modal';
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
  issues?: ResolvedNotification[];
  onDismiss: (id: string, manual?: boolean) => void;
  onNavigate?: () => void;
}

function useUndoCountdown(deadline?: number) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (deadline === undefined) return;
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      const current = Date.now();
      setNow(current);
      if (current < deadline) timer = setTimeout(tick, Math.min(deadline - current, 200));
    };
    tick();
    return () => clearTimeout(timer);
  }, [deadline]);
  return deadline === undefined ? undefined : Math.max(0, deadline - now);
}

export function NotificationCard({ notification, issues, onDismiss, onNavigate }: NotificationCardProps) {
  const [actionPending, setActionPending] = useState(false);
  const [collapsed, setCollapsed] = useState<Set<string>>();
  const [details, setDetails] = useState(false);
  const remaining = useUndoCountdown(notification.undoUntil);
  const count = issues?.length ?? 0;
  const grouped = count > 1;
  const {
    id, event, tone, source, priority, placement, href, linkLabel,
    action, email, progress, createdAt, undoUntil,
  } = notification;
  const top = placement === 'top';
  const isCritical = priority === 'critical' || (tone === 'error' && notification.duration === Infinity);
  const isMail = event === 'mailReceived';
  const isMessage = isMail || event === 'chatReceived' || event === 'mailOpened';
  const showProgress = tone === 'progress' || typeof progress === 'number';
  const metaText =
    typeof progress === 'number' && Number.isFinite(progress)
      ? `${Math.max(0, Math.min(100, Math.round(progress)))}%`
      : event === 'taskReceived' ? '任务' : isMessage ? formatNotificationAge(createdAt) : null;

  const dismiss = (manual = false) => {
    if (issues) setCollapsed(new Set(issues.map(issue => issue.id)));
    else onDismiss(id, manual);
  };
  const handleActionClick = async () => {
    if (!action || actionPending || (undoUntil !== undefined && Date.now() >= undoUntil)) return;
    setActionPending(true);
    try {
      await action.onClick();
      if (action.dismissOnAction !== false) onDismiss(id);
    } finally {
      setActionPending(false);
    }
  };

  if (issues && collapsed && issues.every(issue => collapsed.has(issue.id))) {
    return (
      <TypedButton
        type="button"
        variant="outline"
        className="workspace-notification__collapsed"
        onClick={() => setCollapsed(undefined)}
      >
        <TriangleAlert aria-hidden="true" />
        {count} 项待处理
        <ChevronDown aria-hidden="true" />
      </TypedButton>
    );
  }

  const title = grouped ? `${count} 项异常待处理`
    : remaining === 0 ? '正在确认发送状态' : notification.title;
  const description = grouped
    ? issues?.slice(0, 2).map(issue => issue.title).join('、') + (count > 2 ? '等' : '')
    : notification.description;
  const address = isMail ? email?.trim() : '';
  const showAddress = address && title?.trim().toLowerCase() !== address.toLowerCase();
  const heading = showAddress ? (
    <span className="workspace-notification__sender">
      {title && <bdi title={title}>{title}</bdi>}
      <bdi dir="ltr" title={address}>{address}</bdi>
    </span>
  ) : title;
  const actionable = action && remaining !== 0;
  const actionButton = (grouped || actionable) && (
    <TypedButton
      type="button"
      variant="link"
      size="xs"
      disabled={actionPending}
      className="workspace-notification__action"
      onClick={grouped ? () => setDetails(true) : () => void handleActionClick()}
    >
      {grouped ? '查看待处理项' : action?.label}
    </TypedButton>
  );

  const content = (
    <div className="workspace-notification__content">
      <div className="workspace-notification__header">
        <p className="workspace-notification__title">
          {!grouped && href ? (
            <a
              href={href}
              aria-label={linkLabel || title}
              className="workspace-notification__link-overlay"
              onClick={(e) => {
                if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                e.preventDefault();
                if (onNavigate) onNavigate();
                else dismiss();
                navigateTo(href);
              }}
            >
              {heading}
            </a>
          ) : heading}
        </p>
        {metaText && <span className="workspace-notification__meta">{metaText}</span>}
      </div>
      {!grouped && notification.subtitle && (
        <p className="workspace-notification__subtitle">{notification.subtitle}</p>
      )}
      {description && <p className={isMessage ? 'workspace-notification__preview' : 'workspace-notification__description'}>{description}</p>}
      {!grouped && notification.preview && <p className="workspace-notification__preview">{notification.preview}</p>}
      {showProgress && <NotificationProgress value={progress} variant={source === 'update' ? 'theme' : 'tone'} />}
      {!grouped && href && linkLabel && !isMessage && event !== 'taskReceived' && (
        <span className="workspace-notification__link-hint" aria-hidden="true">{linkLabel}</span>
      )}
      {!top && actionButton}
    </div>
  );
  const symbol = grouped ? (
    <NotificationIcon tone="warning" />
  ) : (
    <NotificationIcon
      tone={tone}
      event={event}
      source={source}
      icon={notification.icon}
      email={email}
      avatarSrc={notification.avatarSrc}
      initials={notification.initials}
      channel={notification.channel}
      title={title}
    />
  );

  return (
    <div
      role={isCritical ? 'alert' : 'status'}
      aria-live={isCritical ? 'assertive' : 'polite'}
      data-tone={grouped ? 'warning' : tone}
      data-source={source}
      data-event={event}
      data-placement={placement}
      className="workspace-notification"
    >
      {symbol}
      {content}
      {remaining !== undefined && remaining > 0 && undoUntil !== undefined && (
        <>
          <span className="workspace-notification__counter">{Math.ceil(remaining / 1000)} 秒</span>
          <NotificationProgress value={100 * remaining / Math.max(1, undoUntil - createdAt)} />
        </>
      )}
      {top && actionButton}
      {!top && (
        <TypedButton
          type="button"
          variant="ghost"
          size="icon-xs"
          className="workspace-notification__close"
          aria-label={issues ? '收起待处理通知' : '关闭通知'}
          onClick={() => dismiss(true)}
        >
          <X aria-hidden="true" />
        </TypedButton>
      )}
      {details && issues && (
        <Modal title="待处理通知" close={() => setDetails(false)}>
          <div className="workspace-notification__issues">
            {issues.map(issue => (
              <NotificationCard
                key={issue.id}
                notification={issue}
                onDismiss={onDismiss}
                onNavigate={() => {
                  setDetails(false);
                  dismiss();
                }}
              />
            ))}
          </div>
        </Modal>
      )}
    </div>
  );
}
