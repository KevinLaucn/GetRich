import { ChatAvatar } from '@/components/common/ChatAvatar';

export function MailComposeIdentity({
  name,
  email,
  avatarUrl,
  initial = Array.from(name || email || '')[0]?.toUpperCase(),
}) {
  return (
    <>
      <ChatAvatar identity={email?.replace(/^<|>$/g, '') || name} initials={initial}
        avatarSrc={avatarUrl} size="sm" className="mx-compose-avatar" />
      {name && <span className="mx-compose-recipient-name">{name}</span>}
      {name && email && ' '}
      {email && <span className="mx-compose-recipient-email">{email}</span>}
    </>
  );
}
