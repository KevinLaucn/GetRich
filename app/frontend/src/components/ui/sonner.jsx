import { Spinner } from '@/components/ui/spinner';
import { useTheme } from 'next-themes';
import { Toaster as Sonner } from 'sonner';
// Bundle the official rules into the served stylesheet for the production CSP.
import 'sonner/dist/styles.css';
import {
  CircleCheckIcon,
  InfoIcon,
  TriangleAlertIcon,
} from 'lucide-react';

const Toaster = ({ ...props }) => {
  const { theme = 'system' } = useTheme();

  return (
    <Sonner
      theme={theme}
      className="toaster group"
      icons={{
        success: (
          <span
            className="inline-flex size-5 items-center justify-center rounded-full text-foreground/80"
            style={{ background: 'var(--surface-unread-badge)' }}
          >
            <CircleCheckIcon className="size-3.5" aria-hidden="true" />
          </span>
        ),
        info: <InfoIcon className="size-4" />,
        warning: <TriangleAlertIcon className="size-4 text-warning-foreground" />,
        error: <TriangleAlertIcon className="size-4 text-warning-foreground" />,
        loading: <Spinner aria-hidden="true" />,
      }}
      style={{
        '--normal-bg': 'var(--popover)',
        '--normal-text': 'var(--popover-foreground)',
        '--normal-border': 'var(--border)',
        '--border-radius': 'var(--radius-xl)',
      }}
      toastOptions={{
        closeButtonAriaLabel: '关闭通知',
        classNames: {
          toast: 'cn-toast min-h-0! rounded-xl! px-3.5! py-2.5!',
          actionButton: 'rounded-lg!',
          cancelButton: 'rounded-lg!',
        },
      }}
      {...props}
    />
  );
};

export { Toaster };
