import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { focusManager, useQueries, useQueryClient } from '@tanstack/react-query';
import type { ExternalContactProfile } from '@/generated/api/types.gen';
import { useContactProfiles } from '@/hooks/useContactProfiles';
import { createImageQueue } from '@/lib/image-queue';
import { getActiveCacheScopeKey, getMemoryCacheScope, queryKeys, subscribeCacheScope } from '@/lib/query-client';
import { fetchChatParticipant } from '@/services/chat';
import { chatContactIdentity } from '@/services/chat/contact-context';
import { contactIdentityKey, contactIdentityToken } from '@/services/contact-identity';
import { connectionIdentity, type WorkspaceChatConversation } from '@/hooks/useSocialInbox';

const profileLifetime = 5 * 60_000;
const profileErrorBackoff = 60_000;
const queueProfile = createImageQueue(2, true);

function useVisibleParticipants() {
  const [visible, setVisible] = useState<Set<string>>(() => new Set());
  const observer = useMemo(() => typeof IntersectionObserver === 'undefined' ? null :
    new IntersectionObserver(records => {
      setVisible(previous => {
        const next = new Set(previous);
        for (const record of records) {
          const id = (record.target as HTMLElement).dataset.chatRowKey;
          if (!id || !record.target.isConnected) continue;
          if (record.isIntersecting) next.add(id);
          else next.delete(id);
        }
        return previous.size === next.size && [...next].every(id => previous.has(id)) ? previous : next;
      });
    }), []);
  const observeRow = useCallback((node: HTMLElement | null) => {
    const id = node?.dataset.chatRowKey;
    if (!observer || !node || !id) return;
    observer.observe(node);
    return () => {
      observer.unobserve(node);
      setVisible(previous => {
        if (!previous.has(id)) return previous;
        const next = new Set(previous);
        next.delete(id);
        return next;
      });
    };
  }, [observer]);
  return { visible, observeRow };
}

export function useChatParticipants(rows: WorkspaceChatConversation[] | undefined, openedId: string | null) {
  const memory = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope);
  const scope = getActiveCacheScopeKey();
  const client = useQueryClient();
  const { entries, byId, keys, authority } = useMemo(() => {
    const revisions = new Set<string>();
    const entries = (rows ?? []).map((row) => {
      const { connection } = row;
      const key = contactIdentityKey({ channel: row.channel, ...chatContactIdentity(row) });
      const revision = connection && connectionIdentity(connection);
      if (revision) revisions.add(revision);
      const profileKey = scope && connection?.capabilities.participantProfile && key.externalValue
        ? [...queryKeys.social.participantScope(scope, connection.connectionId), revision, memory, row.id, key.externalValue]
        : undefined;
      return { row, id: row.accountId + ':' + row.id, key, profileKey, token: contactIdentityToken(key) };
    });
    return {
      entries,
      byId: new Map(entries.map(entry => [entry.id, entry])),
      keys: scope ? entries.map(({ key }) => key) : [],
      authority: JSON.stringify([...revisions].sort()),
    };
  }, [rows, memory, scope]);
  const linked = useContactProfiles(keys, authority);
  const { visible, observeRow } = useVisibleParticipants();
  // The Instagram list supplies a handle but no picture. Keep just the open
  // thread and visible rows subscribed so scrolling cancels stale work.
  const foreground = useSyncExternalStore(focusManager.subscribe, () => focusManager.isFocused());
  const requested = useMemo(() => {
    const ids = new Set(foreground ? visible : []);
    if (openedId) ids.add(openedId);
    return [...ids].flatMap(id => {
      const entry = byId.get(id);
      if (!entry) return [];
      const { row, key, profileKey } = entry;
      const { connection } = row;
      if (!profileKey || !connection) return [];
      const preview = connection.provider === 'meta' &&
        row.channel === 'instagram' && !row.participantPicture;
      if (id !== openedId && !preview) return [];
      return [{ id, connection, thread: row.id, peer: key.externalValue, profileKey }];
    });
  }, [byId, foreground, visible, openedId]);
  useEffect(() => { queueProfile.select(openedId); }, [openedId]);
  const profiles = useQueries({
    queries: requested.map(({ id, connection, thread, peer, profileKey }) => ({
      queryKey: profileKey,
      queryFn: ({ signal }: { signal: AbortSignal }) => queueProfile(signal, () => {
        if (memory !== getMemoryCacheScope()) throw new DOMException('Chat scope changed', 'AbortError');
        return fetchChatParticipant(connection, thread, peer, signal);
      }, id === openedId, id),
      staleTime: profileLifetime,
      gcTime: profileLifetime,
      retry: false,
      retryOnMount: id === openedId || Date.now() - (client.getQueryState(profileKey)?.errorUpdatedAt ?? 0) >= profileErrorBackoff,
      refetchOnWindowFocus: id === openedId,
    })),
    combine: results => Object.fromEntries(results.map((result, i) =>
      [requested[i].id, result.isError ? undefined : result.data])),
  });
  const participants = useMemo(() => entries.map(({ row, id, key, profileKey, token }) => {
    const contact = linked[token];
    const cached = profileKey && client.getQueryState<ExternalContactProfile>(profileKey);
    const profile = profiles[id] ?? (cached?.status === 'success' && Date.now() - cached.dataUpdatedAt < profileLifetime
      ? cached.data : undefined);
    return {
      row,
      id,
      avatarIdentity: contact?.contactId ?? (key.externalValue ? token : row.channel + ':' + id),
      from: contact?.name || profile?.displayName || row.name,
      avatarUrl: profile?.avatarUrl ?? row.participantPicture ?? undefined,
      handle: profile?.username ?? row.participantUsername ?? undefined,
    };
  }), [entries, linked, profiles, client]);
  return { participants, observeRow };
}
