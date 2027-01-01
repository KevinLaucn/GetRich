import { useCallback, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { notify } from '@/components/common/notifications';
import {
  broadcastQueryInvalidation, getMemoryCacheScope, queryKeys, subscribeCacheScope,
} from '@/lib/query-client';
import { broadcastChatDirectoryChange } from '@/services/chat/cache';
import { setIntegrationEnabled } from '@/services/integrations/connection-state';
import {
  fetchMetaFacebookConfig, fetchMetaInstagramConfig,
  saveMetaFacebookConfig, saveMetaInstagramConfig,
} from '@/services/integrations/meta';
import { fetchWechatBot } from '@/services/integrations/wechat-bot';

// The directory contains accounts, not the provider switch. In particular
// Meta must be enabled before OAuth can create the first directory entry.
export function useChannelControl<T extends { enabled: boolean; revision?: string | null }>(
  managed: boolean,
  reloadConnections: (() => Promise<unknown>) | null,
  provider: string,
  name: string,
  read: (signal: AbortSignal) => Promise<T>,
  save: (enabled: boolean, revision: string, config: T) => Promise<T | void>,
) {
  const scope = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope);
  const client = useQueryClient();
  const options = useMemo(() => ({
    queryKey: queryKeys.integrations.provider(scope, provider),
    queryFn: ({ signal }: { signal: AbortSignal }) => read(signal),
    retry: false,
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: true,
    meta: { persist: false },
  }), [scope, provider, read]);
  const { queryKey } = options;
  const query = useQuery({ ...options, enabled: managed });
  const data = managed ? query.data : undefined;
  const writing = useRef(false);
  const [busy, setBusy] = useState(false);
  const disabled = !data?.revision || query.isError || query.isFetching || busy;
  const reload = useCallback(async () => {
    if (!managed || scope !== getMemoryCacheScope()) throw new DOMException('Scope changed', 'AbortError');
    // Manual reads and conflict recovery must update the same cache as the card.
    void reloadConnections?.();
    const result = await client.fetchQuery(options);
    if (scope !== getMemoryCacheScope()) throw new DOMException('Scope changed', 'AbortError');
    return result;
  }, [managed, client, options, reloadConnections, scope]);

  async function refresh(updated?: T | void) {
    if (scope !== getMemoryCacheScope()) return;
    await client.cancelQueries({ queryKey, exact: true });
    if (scope !== getMemoryCacheScope()) return;
    if (updated) client.setQueryData(queryKey, updated);
    broadcastQueryInvalidation(queryKey);
    if (reloadConnections) broadcastChatDirectoryChange();
    await Promise.all([updated ? undefined : query.refetch(), reloadConnections?.()]);
  }

  async function toggle(enabled: boolean) {
    if (disabled || !data?.revision || writing.current || scope !== getMemoryCacheScope()) return;
    writing.current = true;
    setBusy(true);
    try {
      const updated = await save(enabled, data.revision, data);
      await refresh(updated);
    } catch (error) {
      if (scope !== getMemoryCacheScope()) return;
      const conflict = error && typeof error === 'object' && 'code' in error && error.code === 'integration_changed';
      notify.error({
        title: `无法更新 ${name} 状态`,
        description: conflict ? '配置已在其他窗口更新，请核对后重试。' : '请刷新配置，核对当前状态后重试。',
        scopeKey: scope,
      });
      await Promise.all([query.refetch(), reloadConnections?.()]);
    } finally {
      writing.current = false;
      setBusy(false);
    }
  }

  return { data, busy, disabled, loading: managed && query.isPending, error: managed && query.isError, toggle, refresh, reload };
}

export function useChannelControls(managed: boolean, reloadConnections: () => Promise<unknown>) {
  const facebook = useChannelControl(
    managed, reloadConnections, 'meta-facebook', 'Meta Facebook', fetchMetaFacebookConfig,
    (enabled, expectedRevision) => saveMetaFacebookConfig({ enabled, expectedRevision }),
  );
  const instagram = useChannelControl(
    managed, reloadConnections, 'meta-instagram', 'Meta Instagram', fetchMetaInstagramConfig,
    (enabled, expectedRevision) => saveMetaInstagramConfig({ enabled, expectedRevision }),
  );
  const wechat = useChannelControl(
    managed, reloadConnections, 'wechat-bot', '微信 Bot', fetchWechatBot,
    (enabled, revision) => setIntegrationEnabled('wechat-bot', enabled, revision),
  );
  return { facebook, instagram, wechat };
}
