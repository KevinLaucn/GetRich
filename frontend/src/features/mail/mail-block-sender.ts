export interface BlockSenderAddress {
  name?: string | null;
  email?: string | null;
}

export interface BlockSenderMessage {
  draft?: boolean;
  timestamp?: number | null;
  from?: BlockSenderAddress[] | null;
}

export interface ResolvedBlockSender {
  name: string;
  email: string;
}

export interface BlockedSenderEntry {
  email: string;
  name?: string | null;
  blockedAt?: string | null;
}

const normalizeAddress = (value: unknown): string =>
  typeof value === 'string' ? value.trim().toLowerCase() : '';
const mailboxAddress = /^[^\s\x00-\x1f\x7f-\x9f@<>,;]+@[^\s\x00-\x1f\x7f-\x9f@<>,;]+$/;
const timestamp = (message: BlockSenderMessage | null | undefined): number =>
  typeof message?.timestamp === 'number' && Number.isFinite(message.timestamp)
    ? message.timestamp
    : 0;

/** Use only a single, well-formed From on a real message. A thread's participants
 * pool From, To and Cc and must never identify a sender for a block action. */
export function resolveMailBlockSender(
  messages: BlockSenderMessage[] | null | undefined,
  ownAddress: string | null | undefined,
  aliases: string[] = [],
): ResolvedBlockSender | null {
  const own = normalizeAddress(ownAddress);
  if (!mailboxAddress.test(own)) return null;
  const ownAddresses = new Set([
    own,
    ...(Array.isArray(aliases) ? aliases.map(normalizeAddress) : []),
  ]);
  const ordered = (Array.isArray(messages) ? messages : [])
    .filter((message) => message?.draft !== true)
    .slice()
    .sort((a, b) => timestamp(b) - timestamp(a));
  for (const message of ordered) {
    // If the newest unresolved author is ambiguous, don't substitute an older
    // sender. Only skip a message when its author is known to be this mailbox.
    if (!Array.isArray(message?.from) || message.from.length !== 1) return null;
    const author = message.from[0];
    const email = normalizeAddress(author?.email);
    if (!mailboxAddress.test(email) || email.length > 254) return null;
    if (ownAddresses.has(email)) continue;
    const name = typeof author.name === 'string' ? author.name.trim().slice(0, 128) : '';
    return { name: name || email.slice(0, 128), email };
  }
  return null;
}
