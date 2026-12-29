import { Spinner } from '@/components/ui/spinner';
import type { ReactNode } from 'react';
import {
  Bell,
  CalendarClock,
  CheckCheck,
  CircleCheck,
  CircleX,
  CloudOff,
  Info,
  LockKeyhole,
  Mail,
  MessageCircle,
  MonitorDown,
  RefreshCw,
  Send,
  TriangleAlert,
} from 'lucide-react';
import { ContactAvatar } from '@/components/common/ContactAvatar';
import { AvatarBadge } from '@/components/ui/avatar';
import type { NotificationEvent } from './notification-policy';
import type { NotificationSource, NotificationTone } from './notification-types';

export interface NotificationIconProps {
  event?: NotificationEvent;
  tone: NotificationTone;
  source?: NotificationSource;
  icon?: ReactNode;
  email?: string;
  avatarSrc?: string | null;
  initials?: string;
  channel?: string;
  title?: string;
}

export function NotificationIcon({
  event,
  tone,
  source,
  icon,
  email,
  avatarSrc,
  initials,
  channel,
  title,
}: NotificationIconProps) {
  if (icon) {
    return (
      <span className="workspace-notification__icon" aria-hidden="true">
        {icon}
      </span>
    );
  }

  if (event !== 'mailOpened' && (avatarSrc || channel || email || initials)) {
    return (
      <span className="workspace-notification__avatar" aria-hidden="true">
        <ContactAvatar
          className="size-9"
          identity={email || title}
          channel={event === 'mailReceived' ? undefined : channel}
          avatarSrc={avatarSrc}
          initials={initials ?? Array.from(title?.trim() || email || '')[0]?.toUpperCase()}
        />
        {event === 'mailReceived' && (
          <AvatarBadge className="workspace-notification__badge">
            <Mail aria-hidden="true" />
          </AvatarBadge>
        )}
      </span>
    );
  }

  let symbol: ReactNode;
  if (event === 'mailOpened') {
    symbol = <CheckCheck aria-hidden="true" />;
  } else if (event === 'taskReceived') {
    symbol = <CalendarClock aria-hidden="true" />;
  } else if (event === 'authorizationExpired' || event === 'authorizationExpiring') {
    symbol = <LockKeyhole aria-hidden="true" />;
  } else if (event === 'connectionLost' || event === 'syncFailed') {
    symbol = <CloudOff aria-hidden="true" />;
  } else if (tone === 'success') {
    symbol = <CircleCheck aria-hidden="true" />;
  } else if (tone === 'error') {
    symbol = <CircleX aria-hidden="true" />;
  } else if (tone === 'warning') {
    symbol = <TriangleAlert aria-hidden="true" />;
  } else if (tone === 'loading') {
    symbol = <Spinner aria-hidden="true" />;
  } else if (event === 'mailSending') {
    symbol = <Send aria-hidden="true" />;
  } else if (event === 'syncRunning') {
    symbol = <RefreshCw aria-hidden="true" />;
  } else if (source === 'chat') {
    symbol = <MessageCircle aria-hidden="true" />;
  } else if (source === 'mail') {
    symbol = <Mail aria-hidden="true" />;
  } else if (source === 'update') {
    symbol = <MonitorDown aria-hidden="true" />;
  } else if (tone === 'info' || tone === 'progress') {
    symbol = <Info aria-hidden="true" />;
  } else {
    symbol = <Bell aria-hidden="true" />;
  }

  return (
    <span className="workspace-notification__icon" aria-hidden="true">
      {symbol}
    </span>
  );
}
