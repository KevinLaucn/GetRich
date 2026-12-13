import { Avatar, AvatarFallback } from '@/components/ui/avatar';

export function MailComposeIdentity({
  name,
  email,
  initial = Array.from(name || email || '')[0]?.toUpperCase(),
}) {
  return (
    <>
      <Avatar size="sm" className="mx-compose-avatar" aria-hidden="true">
        <AvatarFallback>{initial}</AvatarFallback>
      </Avatar>
      {name && <span className="mx-compose-recipient-name">{name}</span>}
      {name && email && ' '}
      {email && <span className="mx-compose-recipient-email">{email}</span>}
    </>
  );
}
