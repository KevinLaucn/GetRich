import type { ComponentPropsWithoutRef, ComponentType, ReactNode } from 'react';
import { X } from 'lucide-react';
import { toast } from 'sonner';
import { ChatAvatar } from '@/components/common/ChatAvatar';
import { Button } from '@/components/ui/button';
import { navigateTo } from '@/lib/browser-navigation';

const TypedButton = Button as ComponentType<
  ComponentPropsWithoutRef<'button'> & { variant?: string; size?: string }
>;

export interface WorkspaceNotificationOptions {
  id?: string | number;
  title?: string;
  subtitle?: ReactNode;
  description?: ReactNode;
  email?: string;
  channel?: string;
  avatarSrc?: string | null;
  initials?: string;
  icon?: ReactNode;
  href?: string;
  linkLabel?: string;
  actionLabel?: ReactNode;
  onAction?: () => void;
  duration?: number;
}

/**
 * Reusable rich toast notification for Mail, Chat, and workspace alerts.
 * Clamps body copy to two lines and optionally links the entire card to its destination.
 */
export function showWorkspaceNotification({
  id,
  title,
  subtitle,
  description,
  email,
  channel,
  avatarSrc,
  initials,
  icon,
  href,
  linkLabel,
  actionLabel,
  onAction,
  duration = 6000,
}: WorkspaceNotificationOptions) {
  const fallbackInitials = initials ?? (title?.trim()?.[0]?.toUpperCase() || '');
  return toast.custom(
    (toastId) => (
      <div
        role="status"
        className="relative flex w-full max-w-sm items-start gap-3 rounded-xl border border-border bg-popover p-3.5 text-popover-foreground shadow-lg"
      >
        <div className="shrink-0 pt-0.5">
          {icon ?? (
            <ChatAvatar
              identity={email || title}
              channel={channel}
              avatarSrc={avatarSrc}
              initials={fallbackInitials}
            />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium text-foreground">
            {href ? (
              <a
                href={href}
                aria-label={linkLabel}
                className="after:absolute after:inset-0 after:rounded-xl focus-visible:after:ring-2 focus-visible:after:ring-ring"
                onClick={(event) => {
                  if (
                    event.defaultPrevented ||
                    event.button !== 0 ||
                    event.metaKey ||
                    event.ctrlKey ||
                    event.shiftKey ||
                    event.altKey
                  )
                    return;
                  event.preventDefault();
                  toast.dismiss(toastId);
                  navigateTo(href);
                }}
              >
                {title}
              </a>
            ) : (
              title
            )}
          </p>
          {subtitle && (
            <p className="truncate text-xs font-medium text-foreground/80">{subtitle}</p>
          )}
          {description && (
            <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">{description}</p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {!href && actionLabel && onAction && (
            <TypedButton
              type="button"
              variant="outline"
              size="xs"
              onClick={() => {
                toast.dismiss(toastId);
                onAction();
              }}
            >
              {actionLabel}
            </TypedButton>
          )}
          <TypedButton
            type="button"
            variant="ghost"
            size="icon-xs"
            className="relative size-6 cursor-pointer rounded-full text-muted-foreground hover:bg-card hover:text-foreground"
            aria-label="关闭通知"
            onClick={() => toast.dismiss(toastId)}
          >
            <X className="size-3.5" strokeWidth={2.5} aria-hidden="true" />
          </TypedButton>
        </div>
      </div>
    ),
    { id, duration },
  );
}
