import { Spinner } from '@/components/ui/spinner';
import type { ReactNode } from 'react';
import {
  Bell,
  CircleCheck,
  CircleX,
  Info,
  Mail,
  MonitorDown,
  TriangleAlert,
} from 'lucide-react';
import { ContactAvatar } from '@/components/common/ContactAvatar';
import type { NotificationSource, NotificationTone } from './notification-types';

export interface NotificationIconProps {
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

  if (avatarSrc || channel || email) {
    return (
      <span className="shrink-0 pt-0.5" aria-hidden="true">
        <ContactAvatar
          identity={email || title}
          channel={channel}
          avatarSrc={avatarSrc}
          initials={initials ?? (title?.trim()?.[0]?.toUpperCase() || '')}
        />
      </span>
    );
  }

  let symbol: ReactNode;
  if (tone === 'success') {
    symbol = <CircleCheck aria-hidden="true" />;
  } else if (tone === 'error') {
    symbol = <CircleX aria-hidden="true" />;
  } else if (tone === 'warning') {
    symbol = <TriangleAlert aria-hidden="true" />;
  } else if (tone === 'loading') {
    symbol = <Spinner aria-hidden="true" />;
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
