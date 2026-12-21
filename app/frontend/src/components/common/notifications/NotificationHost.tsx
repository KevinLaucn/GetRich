import { useTheme } from 'next-themes';
import { Toaster as Sonner } from 'sonner';
import 'sonner/dist/styles.css';
import { NOTIFICATION_POLICY } from './notification-policy';
import './notifications.css';

export function NotificationHost() {
  const { theme = 'system', resolvedTheme } = useTheme();
  const sonnerTheme =
    resolvedTheme === 'dark' ? 'dark' : resolvedTheme === 'light' ? 'light' : (theme as 'light' | 'dark' | 'system');

  return (
    <Sonner
      theme={sonnerTheme}
      position="bottom-right"
      visibleToasts={NOTIFICATION_POLICY.visibleToasts}
      expand={true}
      gap={NOTIFICATION_POLICY.gap}
      closeButton={false}
      className="toaster group workspace-toaster"
      containerAriaLabel="工作台通知"
      offset={{
        right: 'var(--workspace-toast-right)',
        bottom: 'var(--workspace-toast-bottom)',
      }}
      mobileOffset={{
        left: 'var(--workspace-corner-edge)',
        right: 'var(--workspace-toast-right)',
        bottom: 'var(--workspace-toast-bottom)',
      }}
    />
  );
}
