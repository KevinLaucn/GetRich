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

export function splitRfc5322Addresses(value?: string | null): string[] {
  const input = (value || '').replace(/\r?\n[ \t]+/g, ' ');
  if (!input.trim()) return [];
  const entries: string[] = [];
  let current = '';
  let inQuotes = false;
  let escaped = false;
  let commentDepth = 0;
  let inAngle = false;

  const pushCurrent = () => {
    const trimmed = current.trim();
    if (trimmed) entries.push(trimmed);
    current = '';
  };

  for (const ch of input) {
    if (escaped) {
      if (commentDepth === 0) current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && (inQuotes || commentDepth > 0)) {
      escaped = true;
      if (commentDepth === 0) current += ch;
      continue;
    }
    if (inQuotes) {
      if (ch === '"') inQuotes = false;
      if (commentDepth === 0) current += ch;
      continue;
    }
    if (ch === '"' && commentDepth === 0) {
      inQuotes = true;
      current += ch;
      continue;
    }
    if (ch === '(') {
      commentDepth += 1;
      continue;
    }
    if (ch === ')') {
      if (commentDepth > 0) commentDepth -= 1;
      continue;
    }
    if (commentDepth > 0) {
      continue;
    }
    if (ch === '<') {
      inAngle = true;
      current += ch;
      continue;
    }
    if (ch === '>') {
      inAngle = false;
      current += ch;
      continue;
    }
    if (!inAngle && ch === ':') {
      // RFC 5322 group prefix (`Team: a@x.com, b@y.com;`)
      current = '';
      continue;
    }
    if (!inAngle && (ch === ',' || ch === ';')) {
      pushCurrent();
      continue;
    }
    current += ch;
  }
  pushCurrent();
  return entries;
}

export function addressKey(value: string): string {
  const trimmed = value.trim();
  const lt = trimmed.lastIndexOf('<');
  const gt = trimmed.lastIndexOf('>');
  if (lt !== -1 && gt > lt) {
    return trimmed.slice(lt + 1, gt).trim().toLowerCase();
  }
  return trimmed.toLowerCase();
}

export function mailRecipients(value?: string | null): string[] {
  return splitRfc5322Addresses(value);
}

export function addMailRecipients(existing: string, newValue: string): string | null {
  const next = mailRecipients(existing);
  const additions = newValue
    .split(/[\r\n]+/)
    .flatMap((line) => splitRfc5322Addresses(line));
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

function unquoteDisplayName(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\(.)/g, '$1').trim();
  }
  return trimmed;
}

export function recipientIdentity(
  value: string,
  names: Record<string, string> = {},
): MailRecipientIdentity {
  const trimmed = value.trim();
  const lt = trimmed.lastIndexOf('<');
  const gt = trimmed.lastIndexOf('>');
  const hasAngle = lt !== -1 && gt > lt;
  const email = (hasAngle ? trimmed.slice(lt + 1, gt) : trimmed).trim();
  const key = addressKey(email);
  const rawName = hasAngle ? unquoteDisplayName(trimmed.slice(0, lt)) : '';
  const name = rawName || (Object.hasOwn(names, key) ? names[key] : '');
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
  const ownKeys = new Set(
    [ownAddress, ...ownAliases].map(addressKey).filter(Boolean),
  );
  const seen = new Set(ownKeys);
  const unique = (entries: string[]): string[] =>
    entries.filter((entry) => {
      const key = addressKey(entry);
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  const firstFallbackSelf = (entries: string[]): string => {
    for (const entry of entries) {
      const key = addressKey(entry);
      if (key && ownKeys.has(key)) return entry;
    }
    return '';
  };

  if (!replyAll) {
    const candidates = outgoing
      ? mailRecipients(message.to)
      : mailRecipients(message.replyTo || message.fromEmail || message.from);
    const external = unique(candidates);
    const primary = external.length > 0 ? external[0] : firstFallbackSelf(candidates);
    return {
      to: primary,
      cc: '',
    };
  }

  const toCandidates = [
    ...(outgoing ? [] : mailRecipients(message.replyTo || message.fromEmail || message.from)),
    ...mailRecipients(message.to),
  ];
  const ccCandidates = mailRecipients(message.cc);
  const toList = unique(toCandidates);
  const ccList = unique(ccCandidates);
  if (toList.length === 0 && ccList.length > 0) {
    // When Reply-All only has external Cc recipients (e.g. self-addressed To),
    // promote the first external Cc to To so the reply remains sendable without leaking Bcc.
    return {
      to: ccList[0],
      cc: ccList.slice(1).join(', '),
    };
  }
  if (toList.length === 0 && ccList.length === 0) {
    const fallback = firstFallbackSelf(toCandidates) || firstFallbackSelf(ccCandidates);
    return { to: fallback, cc: '' };
  }
  return {
    to: toList.join(', '),
    cc: ccList.join(', '),
  };
}

/** Retain the first public recipient (To before Cc); never silently expose a
 * Bcc address also present in To/Cc. Plus-addresses/aliases are distinct. */
export function normalizeSendRecipients(
  fields: { to: MailRecipientIdentity[]; cc: MailRecipientIdentity[]; bcc: MailRecipientIdentity[] },
): typeof fields {
  const key = (r: MailRecipientIdentity) => r.email.trim().replace(/[A-Z]/g, (c) => c.toLowerCase());
  const seen = new Set<string>();
  const unique = (items: MailRecipientIdentity[], used: Set<string>) => items.filter((r) => {
    const id = key(r);
    if (used.has(id)) return false;
    used.add(id);
    return true;
  });
  const to = unique(fields.to, seen);
  const cc = unique(fields.cc, seen);
  if (fields.bcc.some((r) => seen.has(key(r)))) {
    throw new Error('同一邮箱同时出现在收件人/抄送和密送中。请确认其可见范围后再发送。');
  }
  return { to, cc, bcc: unique(fields.bcc, new Set()) };
}
