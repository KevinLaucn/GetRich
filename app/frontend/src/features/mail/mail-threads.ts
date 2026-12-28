import { mailRecipients, recipientIdentity } from './mail-recipients.ts';
import type { MailContactLike, MailThreadItem } from '../../services/mock/mail-threads.ts';

export {
  demoThreadRouteId,
  groupMailRows,
  indexMailThreads,
  readMailThread,
  type MailContactLike,
  type MailThreadItem,
} from '../../services/mock/mail-threads.ts';

export interface ThreadParticipant {
  key: string;
  name: string;
  display: string;
  email: string;
  isOwn: boolean;
  initials: string;
}

// Keep the first and last two of the initial thread visible. Messages that
// arrive after that window must not fold messages the reader already sees.
export function splitThreadCards<T extends { id: string }>(
  messages: T[],
  openedIds: Set<string>,
): { first: T[]; middle: T[]; last: T[] } {
  const newestOpenedIndex = messages.findLastIndex(({ id }) => openedIds.has(id));
  const middleEnd = newestOpenedIndex - 1;
  if (middleEnd <= 1) return { first: messages, middle: [], last: [] };
  return {
    first: messages.slice(0, 1),
    middle: messages.slice(1, middleEnd),
    last: messages.slice(middleEnd),
  };
}

function contactInitials(name: string): string {
  return String(name || '')
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => Array.from(part)[0] ?? '')
    .join('')
    .toUpperCase();
}

export function extractThreadParticipants(
  messages: Array<MailThreadItem | null | undefined> = [],
  ownAddress: string = '',
): ThreadParticipant[] {
  const own = String(ownAddress || '').trim().toLowerCase();
  const seen = new Map<string, ThreadParticipant>();
  const add = (
    name: string | null | undefined,
    email: string | null | undefined,
    isOwn: boolean = false,
  ): void => {
    const cleanEmail = String(email || '').trim();
    const cleanName = String(name || '').trim() || cleanEmail;
    if (!cleanName && !cleanEmail) return;
    const key = (cleanEmail || cleanName).toLowerCase();
    const existing = seen.get(key);
    if (existing) {
      if (!existing.email && cleanEmail) existing.email = cleanEmail;
      if (existing.name === existing.email && cleanName && cleanName !== cleanEmail) {
        existing.name = cleanName;
        existing.initials = contactInitials(isOwn ? '我' : cleanName);
      }
      return;
    }
    const ownMatch = isOwn || Boolean(own && cleanEmail.toLowerCase() === own);
    const display = ownMatch ? '我' : cleanName;
    seen.set(key, {
      key,
      name: cleanName || display,
      display,
      email: cleanEmail,
      isOwn: ownMatch,
      initials: contactInitials(display),
    });
  };
  const addField = (
    value: string | MailContactLike | Array<string | MailContactLike> | null | undefined,
    fallbackName: string = '',
    isOutgoing: boolean = false,
  ): void => {
    if (Array.isArray(value)) {
      for (const entry of value) {
        if (!entry) continue;
        if (typeof entry === 'string') {
          const clean = entry.trim();
          add(fallbackName || clean, clean.includes('@') ? clean : '', isOutgoing);
        } else if (typeof entry === 'object') {
          add(entry.name || entry.email, entry.email, isOutgoing);
        }
      }
      return;
    }
    if (value && typeof value === 'object') {
      add(value.name || value.email, value.email, isOutgoing);
      return;
    }
    const list = mailRecipients(String(value || ''));
    list.forEach((entry, index) => {
      const { email, name } = recipientIdentity(entry);
      add(name || (index === 0 && fallbackName) || email, email, isOutgoing && index === 0);
    });
  };
  for (const message of messages) {
    if (!message) continue;
    const outgoing = message.direction === 'outgoing';
    if (Array.isArray(message.from)) {
      addField(message.from, '', outgoing);
    } else {
      add(message.from, message.fromEmail || (outgoing ? ownAddress : ''), outgoing);
    }
    addField(message.to, typeof message.toName === 'string' ? message.toName : '', false);
    addField(message.cc, '', false);
  }
  return Array.from(seen.values());
}
export function mailReplySubjectKey(name: string): string {
  return name.replace(/^(?:(?:re|回复)\s*[:：]\s*)+/i, '').trim().replace(/\s+/g, ' ').toLowerCase();
}

export function liveMailConversationTitle(
  base: string,
  newest: string | null | undefined,
  internalTitle?: string | null,
): string {
  const title = newest?.trim();
  return internalTitle?.trim() ||
    (title && mailReplySubjectKey(title) !== mailReplySubjectKey(base) ? title : base);
}
