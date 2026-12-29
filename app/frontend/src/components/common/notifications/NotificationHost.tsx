import { useEffect, useState, type CSSProperties } from 'react';
import { useTheme } from 'next-themes';
import { Toaster as Sonner } from 'sonner';
import 'sonner/dist/styles.css';
import { NOTIFICATION_POLICY } from './notification-policy';
import { setNotificationLimit } from './notification-service';
import './notifications.css';

export function NotificationHost() {
  const { theme = 'system', resolvedTheme } = useTheme();
  const [capacity, setCapacity] = useState<number>(NOTIFICATION_POLICY.visibleToasts);
  const sonnerTheme =
    resolvedTheme === 'dark' ? 'dark' : resolvedTheme === 'light' ? 'light' : (theme as 'light' | 'dark' | 'system');

  useEffect(() => {
    const short = window.matchMedia('(max-height: 33rem)');
    const medium = window.matchMedia('(max-height: 44rem)');
    const fit = () => {
      const limit = short.matches ? 1 : medium.matches ? 2 : NOTIFICATION_POLICY.visibleToasts;
      setCapacity(limit);
      setNotificationLimit(limit);
    };
    fit();
    short.addEventListener('change', fit);
    medium.addEventListener('change', fit);
    return () => {
      short.removeEventListener('change', fit);
      medium.removeEventListener('change', fit);
    };
  }, []);

  return (
    <Sonner
      theme={sonnerTheme}
      position="bottom-right"
      visibleToasts={NOTIFICATION_POLICY.visibleToasts}
      expand={true}
      gap={NOTIFICATION_POLICY.gap}
      closeButton={false}
      className="toaster group workspace-toaster"
      style={{ '--notification-capacity': capacity } as CSSProperties}
      containerAriaLabel="工作台通知"
      offset={{
        top: 'max(calc(var(--size-workspace-toolbar-compact) + var(--workspace-corner-edge) * 2), env(safe-area-inset-top))',
        right: 'var(--workspace-toast-right)',
        bottom: 'var(--workspace-toast-bottom)',
      }}
      mobileOffset={{
        top: 'calc(env(safe-area-inset-top) + var(--size-workspace-toolbar-compact) + var(--workspace-corner-edge))',
        left: 'var(--workspace-corner-edge)',
        right: 'var(--workspace-toast-right)',
        bottom: 'var(--workspace-toast-bottom)',
      }}
    />
  );
}
