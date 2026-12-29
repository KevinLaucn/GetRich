import { useCallback, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { chatChannelNames } from '@/config/chat-channels';
import { workspacePaths } from '@/config/page-paths';
import type { ChannelConnection, CrmIdentityInput } from '@/generated/api/types.gen';
import { navigateTo } from '@/lib/browser-navigation';
import { getActiveCacheScopeKey, getMemoryCacheScope } from '@/lib/query-client';
import { chatContactIdentity, chatContactScope } from '@/services/chat/contact-context';
import { chatProviderLabel } from '@/services/chat/capabilities';
import { contactIdentityKey, contactIdentityToken } from '@/services/contact-identity';
import { chatMessages } from '@/services/chat/chat-state';
import {
  useSocialInbox,
  type SocialInboxState,
  type WorkspaceChatConversation,
} from './useSocialInbox';

export interface ContactConversation {
  identity: CrmIdentityInput;
  name: string;
  account: string;
  title: string;
  timestamp: number;
  id: string;
  open: () => void;
}

interface ContactConversationOptions {
  live: boolean;
  enabled: boolean;
  identities: readonly CrmIdentityInput[];
  /** A defined search (including '') opens the account picker. */
  search?: string;
}

const selectable = (channel: string): channel is 'instagram' | 'facebook' =>
  channel === 'instagram' || channel === 'facebook';

function openChat(id: string) {
  navigateTo(workspacePaths.chat + '?conversation=' + encodeURIComponent(id));
}

function liveConversation(row: WorkspaceChatConversation): ContactConversation {
  const id = row.accountId + ':' + row.id;
  const identity = contactIdentityKey({ channel: row.channel, ...chatContactIdentity(row) });
  const provider = row.connection && chatProviderLabel(row.connection.provider);
  return {
    id,
    identity: {
      ...identity,
      displayName:
        row.channel === 'instagram' && row.participantUsername
          ? '@' + row.participantUsername.replace(/^@/, '')
          : row.participantUsername || row.name,
      linkSource: 'chat',
    },
    name: row.name,
    account: [row.accountUsername || row.connection?.displayName, provider]
      .filter(Boolean)
      .join(' · '),
    title: row.preview.trim() || row.name,
    timestamp: Date.parse(row.updatedAt) || 0,
    open: () => openChat(id),
  };
}

async function exampleConversations(): Promise<ContactConversation[]> {
  const { loadExampleConversations, exampleChatHistory } =
    await import('@/services/chat-example-store');
  return loadExampleConversations()
    .filter((row) => row.status !== 'spam')
    .map((row) => {
      const contact = row.channel === 'web' ? row.visitorId : row.handle;
      const last = chatMessages(row, exampleChatHistory(row), new Date(), false).at(-1);
      return {
        id: row.id,
        identity: {
          ...contactIdentityKey({ channel: row.channel, contact }),
          displayName: row.handle || row.from,
          linkSource: 'chat',
        },
        name: row.from,
        account: row.accountLabel || '',
        title: last?.text || row.topic || row.name,
        timestamp: Date.parse(last?.dateTime ?? '') || 0,
        open: () => openChat(row.id),
      };
    })
    .sort((a, b) => b.timestamp - a.timestamp);
}

export function useContactConversations({
  live,
  enabled,
  identities,
  search,
}: ContactConversationOptions) {
  const picking = search !== undefined;
  const linked = useMemo(
    () =>
      identities.filter(
        (item) => item.integrationAccountId && item.identityScope && item.externalValue,
      ),
    [identities],
  );
  const include = useCallback(
    (connection: ChannelConnection) => {
      if (picking) return selectable(connection.channel);
      const scope = chatContactScope(connection) + ':' + connection.connectionId;
      const channel = connection.channel === 'website' ? 'web' : connection.channel;
      return linked.some(
        (item) =>
          item.channel === channel &&
          item.integrationAccountId === connection.connectionId &&
          item.identityScope === scope,
      );
    },
    [linked, picking],
  );
  const scope = enabled && live && (picking || linked.length) ? getActiveCacheScopeKey() : null;
  const inbox: SocialInboxState = useSocialInbox(scope, include);
  const sample = useQuery({
    queryKey: ['social', 'example-contact', getMemoryCacheScope()],
    enabled: enabled && !live,
    queryFn: exampleConversations,
    gcTime: 0,
  });
  const items = useMemo(() => {
    if (!enabled) return [];
    const rows = live ? inbox.data?.conversations.map(liveConversation) : sample.data;
    if (!rows) return [];
    const tokens = new Set(identities.map(contactIdentityToken));
    const seen = new Set<string>();
    const query = search?.trim().toLowerCase().replace(/^@/, '');
    return rows.filter(({ identity, name, account }) => {
      if (!identity.externalValue) return false;
      const key = contactIdentityToken(identity);
      if (!picking) return tokens.has(key);
      // Several threads can belong to one peer. Only the picker deduplicates
      // those peers, never the history or original navigation target.
      if (!selectable(identity.channel) || seen.has(key)) return false;
      const label = chatChannelNames[identity.channel];
      if (
        query &&
        ![name, identity.displayName, account, label].join(' ').toLowerCase().includes(query)
      )
        return false;
      seen.add(key);
      return true;
    });
  }, [enabled, live, inbox.data, sample.data, identities, search, picking]);
  const unavailable = inbox.data?.unavailableProviders?.some((provider) =>
    picking
      ? provider === 'meta' || provider === 'zernio'
      : identities.some((identity) => identity.identityScope?.startsWith(provider + ':')),
  );
  return {
    items,
    loading: enabled && (live ? inbox.loading && !inbox.isFetchingNextPage : sample.isPending),
    error:
      enabled &&
      (live
        ? Boolean(
            inbox.error ||
            inbox.data?.failedAccountIds.length ||
            inbox.nextPageError ||
            unavailable,
          )
        : sample.isError),
    more: Boolean(scope && inbox.hasNextPage),
    loadingMore: inbox.isFetchingNextPage,
    loadMore: () => {
      void inbox.fetchNextPage();
    },
    retry: () => {
      if (!enabled) return;
      if (!live) void sample.refetch();
      else if (inbox.nextPageError && !inbox.nextPageRequiresRefresh) void inbox.fetchNextPage();
      else inbox.refresh();
    },
  };
}
