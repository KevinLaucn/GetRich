import { ContactAvatar } from '@/components/common/ContactAvatar';

export interface MailComposeIdentityProps {
  name?: string | null;
  email?: string | null;
  avatarUrl?: string | null;
  avatarPending?: boolean;
  initial?: string;
}

export function MailComposeIdentity({
  name,
  email,
  avatarUrl,
  avatarPending = false,
  initial = Array.from(name || email || '')[0]?.toUpperCase(),
}: MailComposeIdentityProps) {
  return (
    <>
      <ContactAvatar
        identity={email?.replace(/^<|>$/g, '') || name || ''}
        initials={initial}
        avatarSrc={avatarUrl ?? undefined}
        avatarPending={avatarPending}
        size="sm"
        className="mx-compose-avatar"
      />
      {name && <span className="mx-compose-recipient-name">{name}</span>}
      {name && email && ' '}
      {email && <span className="mx-compose-recipient-email">{email}</span>}
    </>
  );
}
