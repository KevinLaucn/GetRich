import type { ContactSource } from '../contact-identity';
import type { ChannelConnection, SocialInboxConversation } from '../http-client';

export interface WebsiteVisit {
  title: string;
  url: string;
  visitedAt: string;
}

export interface WebsiteVisitorSession {
  presence: 'online' | 'offline';
  startedAt: string;
  language: string;
  entryPage: string;
  browser: string;
  os: string;
  visits: readonly WebsiteVisit[];
}

export interface ChatContactContext {
  displayNumber?: number;
  status?: string;
  handle?: string;
  providerLabel?: string;
  authorization?: string;
  unreadCount?: number;
  account?: string;
  updatedAt?: string;
  presence?: WebsiteVisitorSession['presence'];
  session?: WebsiteVisitorSession;
  topic?: string;
}

export type ChatContactSelection = ContactSource & {
  id: string;
  channel: string;
  from: string;
  live: boolean;
  chatContext: ChatContactContext;
};

type InboxParticipant = Pick<SocialInboxConversation, 'id' | 'accountId' | 'participantId'> & {
  connection?: Pick<ChannelConnection, 'connectionId' | 'provider' | 'channel'>;
};

export function chatContactScope(connection: InboxParticipant['connection']) {
  return connection?.provider === 'native_website' && connection.channel === 'website'
    ? 'website-conversation' : (connection?.provider ?? 'zernio-legacy');
}

export function chatContactIdentity(row: InboxParticipant) {
  const { connection } = row;
  // The legacy Zernio inbox has a provider account ID but no connection.
  const integrationAccountId = connection ? connection.connectionId : row.accountId;
  if (!integrationAccountId?.trim()) return {};
  const identityScope = chatContactScope(connection);
  // Meta uses the account-scoped peer ID as its thread key. Zernio thread IDs
  // do not identify people, and usernames are mutable on both platforms.
  const contact = identityScope === 'website-conversation'
    ? row.id
    : (row.participantId ?? (connection?.provider === 'meta' ? row.id : null));
  if (!contact?.trim()) return {};
  return {
    contact,
    identityScope,
    integrationAccountId,
  };
}

// Only display public page locations. Never render a visitor's query string,
// credentials, checkout links, or fragments as navigable URLs.
export function publicVisitLocation(raw: string) {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (url.username || url.password) return null;
    const path = url.pathname;
    const publicPage = /^\/(?:products|collections|pages|blogs)\/[\p{L}\p{N}._-]+\/?$/u.test(
      decodeURIComponent(path),
    );
    if (!publicPage && path !== '/' && path !== '/cart') return null;
    return { href: url.origin + path, pathname: path };
  } catch {
    return null;
  }
}
