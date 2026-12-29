import type { ReactNode } from 'react';
import { cn } from 'cn';
import { ContactAvatar } from './ContactAvatar';

interface ContactIdentityHeaderProps {
  name: string;
  email?: string;
  avatarUrl?: string;
  compact?: boolean;
  identity?: string;
  subtitle?: string;
  actions?: ReactNode;
}

export function ContactIdentityHeader({
  name,
  email,
  avatarUrl,
  compact,
  identity,
  subtitle,
  actions,
}: ContactIdentityHeaderProps) {
  const Title = compact ? 'h1' : 'h2';
  return (
    <div
      className={cn(
        'flex min-w-0 items-center gap-2',
        !compact && 'flex-col pt-1 pb-2 text-center',
      )}
    >
      <ContactAvatar
        identity={identity ?? email ?? name}
        displayName={name}
        email={email}
        avatarSrc={avatarUrl}
        className="size-14 [&_[data-slot=avatar-fallback]]:text-xl"
      />
      <div className="min-w-0 max-w-full">
        <div className={actions ? 'flex flex-wrap items-center gap-x-1' : undefined}>
          <Title className="min-w-0 text-lg font-semibold text-foreground wrap-anywhere">
            {name}
          </Title>
          {actions}
        </div>
        {subtitle && subtitle !== name && (
          <p className="text-(length:--font-size-ui) text-muted-foreground wrap-anywhere">
            {subtitle}
          </p>
        )}
      </div>
    </div>
  );
}
