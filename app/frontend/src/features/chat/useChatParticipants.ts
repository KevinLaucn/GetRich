import { useMemo, useSyncExternalStore } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { ExternalContactProfile } from '@/generated/api/types.gen';
import { useContactProfiles } from '@/hooks/useContactProfiles';
import { getActiveCacheScopeKey, getMemoryCacheScope, queryKeys, subscribeCacheScope } from '@/lib/query-client';
import { fetchChatParticipant } from '@/services/chat';
import { chatContactIdentity } from '@/services/chat/contact-context';
import { contactIdentityKey, contactIdentityToken } from '@/services/contact-identity';
import { connectionIdentity, type WorkspaceChatConversation } from '@/hooks/useSocialInbox';

const profileLifetime = 5 * 60_000;

export function useChatParticipants(rows: WorkspaceChatConversation[] | undefined, openedId: string | null) {
  const memory = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope);
  const scope = getActiveCacheScopeKey();
  const client = useQueryClient();
  const { entries, keys, authority } = useMemo(() => {
    const revisions = new Set<string>();
    const entries = (rows ?? []).map((row) => {
      const { connection } = row;
      const key = contactIdentityKey({ channel: row.channel, ...chatContactIdentity(row) });
      const revision = connection && connectionIdentity(connection);
      if (revision) revisions.add(revision);
      const profileKey = scope && connection?.capabilities.participantProfile && key.externalValue
        ? [...queryKeys.social.participantScope(scope, connection.connectionId), revision, memory, row.id, key.externalValue]
        : undefined;
      return { row, id: row.accountId + ':' + row.id, key, profileKey };
    });
    return {
      entries,
      keys: scope ? entries.map(({ key }) => key) : [],
      authority: JSON.stringify([...revisions].sort()),
    };
  }, [rows, memory, scope]);
  const linked = useContactProfiles(keys, authority);
  const selected = entries.find(({ id }) => id === openedId);
  // Only the open conversation may initiate a provider call. A list refresh
  // can reuse a scoped profile but must never fan out across participants.
  const { data, isError } = useQuery({
    queryKey: selected?.profileKey ?? ['social', 'participant', 'disabled'],
    enabled: Boolean(selected?.profileKey),
    queryFn: ({ signal }) => fetchChatParticipant(
      selected!.row.connection!, selected!.row.id, selected!.key.externalValue, signal,
    ),
    staleTime: profileLifetime,
    gcTime: profileLifetime,
    retry: false,
  });
  return useMemo(() => entries.map(({ row, id, key, profileKey }) => {
    const token = contactIdentityToken(key);
    const contact = linked[token];
    const cached = profileKey && client.getQueryState<ExternalContactProfile>(profileKey);
    const profile = id === openedId ? (isError ? undefined : data)
      : cached?.status === 'success' && Date.now() - cached.dataUpdatedAt < profileLifetime
        ? cached.data : undefined;
    return {
      row,
      id,
      avatarIdentity: contact?.contactId ?? (key.externalValue ? token : row.channel + ':' + id),
      from: contact?.name || profile?.displayName || row.name,
      avatarUrl: profile?.avatarUrl ?? row.participantPicture ?? undefined,
      handle: profile?.username ?? row.participantUsername ?? undefined,
    };
  }), [entries, linked, openedId, data, isError, client]);
}
