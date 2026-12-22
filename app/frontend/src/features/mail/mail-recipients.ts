export interface MailRecipientIdentity {
  name: string;
  email: string;
}

export interface ReplyRecipientMessage {
  fromEmail?: string | null;
  from?: string | null;
  toName?: string | null;
  to?: string | null;
  cc?: string | null;
  replyTo?: string | null;
  direction?: string | null;
  folder?: string;
}

export function addressKey(value: string): string {
  return (value.match(/<([^>]+)>/)?.[1] || value).trim().toLowerCase();
}

export function mailRecipients(value?: string | null): string[] {
  return (value || '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function addMailRecipients(existing: string, newValue: string): string | null {
  const next = mailRecipients(existing);
  const additions = mailRecipients(newValue.replace(/[;\r\n]+/g, ','));
  if (
    !additions.every((entry) =>
      /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>.]+$/.test(recipientIdentity(entry).email),
    )
  ) {
    return null;
  }
  const seen = new Set(next.map(addressKey));
  for (const entry of additions) {
    const key = addressKey(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    next.push(entry);
  }
  return next.join(', ');
}

export function hasMailAddress(value?: string | null): boolean {
  return mailRecipients(value).some((entry) => Boolean(recipientIdentity(entry).email));
}

export function recipientIdentity(
  value: string,
  names: Record<string, string> = {},
): MailRecipientIdentity {
  const match = value.match(/^\s*(.*?)\s*<([^>]+)>\s*$/);
  const email = (match?.[2] || value).trim();
  const key = addressKey(email);
  const name = match?.[1] || (Object.hasOwn(names, key) ? names[key] : '');
  return email.includes('@') ? { name, email } : { name: name || value, email: '' };
}

export function replyRecipientNames(message: ReplyRecipientMessage): Record<string, string> {
  const names: Record<string, string> = {};
  if (message.fromEmail && message.from) names[addressKey(message.fromEmail)] = message.from;
  if (message.toName && message.toName !== '我') {
    const list = mailRecipients(message.to);
    if (list.length === 1) names[addressKey(list[0])] = message.toName;
  }
  return names;
}

export function mailRecipientDirectory(
  messages: ReplyRecipientMessage[],
  ownAddress: string,
  ownAliases: readonly string[] = [],
): Record<string, string> {
  const directory = new Map<string, string>();
  const ownKeys = new Set(
    [ownAddress, ...ownAliases].map(addressKey).filter(Boolean),
  );
  for (const message of messages) {
    if (message.folder && ['草稿', '定时发送', '废纸篓', '垃圾邮件'].includes(message.folder))
      continue;
    for (const [email, name] of Object.entries(replyRecipientNames(message))) {
      if (!email.includes('@') || ownKeys.has(email)) continue;
      if (!directory.has(email)) directory.set(email, name);
    }
  }
  return Object.fromEntries(directory);
}

export function replyRecipients(
  message: ReplyRecipientMessage,
  ownAddress: string,
  {
    replyAll = true,
    ownAliases = [],
  }: { replyAll?: boolean; ownAliases?: readonly string[] } = {},
): { to: string; cc: string } {
  const outgoing = message.direction === 'outgoing' || message.folder === '已发送';
  const seen = new Set(
    [ownAddress, ...ownAliases].map(addressKey).filter(Boolean),
  );
  const unique = (entries: string[]): string[] =>
    entries.filter((entry) => {
      const key = addressKey(entry);
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  if (!replyAll) {
    const primary = outgoing
      ? mailRecipients(message.to).slice(0, 1)
      : mailRecipients(message.replyTo || message.fromEmail || message.from).slice(0, 1);
    return {
      to: unique(primary).join(', '),
      cc: '',
    };
  }
  return {
    to: unique([
      ...(outgoing ? [] : mailRecipients(message.replyTo || message.fromEmail || message.from)),
      ...mailRecipients(message.to),
    ]).join(', '),
    cc: unique(mailRecipients(message.cc)).join(', '),
  };
}
