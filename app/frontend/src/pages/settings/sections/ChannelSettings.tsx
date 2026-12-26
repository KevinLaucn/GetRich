import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { PlugZap } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { chatChannelNames } from '@/config/chat-channels';
import {
  socialInboxError,
  useChatConnections,
  useSocialInboxConfiguration,
} from '@/features/chat/useSocialInbox';
import { IntegrationCard, type IntegrationCardApp } from '@/features/integrations/IntegrationCard';
import { navigateTo } from '@/lib/browser-navigation';
import { getMemoryCacheScope } from '@/lib/query-client';
import { broadcastChatDirectoryChange } from '@/services/chat/cache';
import { usesAccountApi } from '@/services/auth/account-session';
import {
  requestAccountOperation,
  type SocialInboxChannel,
  type SocialInboxConfiguration,
} from '@/services/http-client';
import { integrationStatuses } from '@/services/integrations/connection-state';
import { SettingsGroup, SettingsRow } from '../components/SettingsGroup';
import { integrationSettingsPath } from '../settings-sections';
import { ChannelConfigurationDialog, type ChannelMeta } from './ChannelConfigurationDialog';
import { MetaChannelDialog, type MetaChannelKind } from './MetaChannelDialog';

const channelDirectory: Array<{
  id: 'web' | SocialInboxChannel | 'wechat';
  name: string;
  purpose: string;
  zernio?: boolean;
}> = [
  {
    id: 'web',
    name: chatChannelNames.web,
    purpose: '独立站网页在线聊天，实时接待访客咨询。',
  },
  {
    id: 'instagram',
    name: chatChannelNames.instagram,
    purpose: '连接 Instagram 账号，统一接待私信。',
    zernio: true,
  },
  {
    id: 'facebook',
    name: chatChannelNames.facebook,
    purpose: '连接 Facebook 主页，同步 Messenger 会话。',
    zernio: true,
  },
  {
    id: 'whatsapp',
    name: 'WhatsApp',
    purpose: '通过 Zernio 连接 WhatsApp Business。',
    zernio: true,
  },
  {
    id: 'wechat',
    name: chatChannelNames.wechat,
    purpose: '连接微信客服或公众号，统一接待消息咨询。',
  },
];

function isSocialInboxChannel(id: string): id is SocialInboxChannel {
  return id === 'instagram' || id === 'facebook' || id === 'whatsapp';
}

export function ChannelSettings({ live, isSuperAdmin }: { live: boolean; isSuperAdmin: boolean }) {
  const managed = live && isSuperAdmin && usesAccountApi;
  const snapshot = useSyncExternalStore(
    integrationStatuses.subscribe,
    integrationStatuses.getSnapshot,
  );
  const zernioEntry = managed ? snapshot.zernio : undefined;
  const zernioData = zernioEntry?.data;
  const zernioState = zernioData?.state;
  const verified = zernioState === 'verified' ? zernioData : null;
  const needsZernioSetup = zernioState === 'not_configured';
  const serviceDisabled = zernioState === 'disabled';
  const settingsHref = integrationSettingsPath('zernio');

  const {
    config,
    loading: configLoading,
    error: configError,
    setCachedConfig: setConfig,
    commitConfig,
    reload: reloadCachedConfig,
  } = useSocialInboxConfiguration(managed && !needsZernioSetup);
  const {
    connections,
    reload: reloadConnections,
    loading: connectionsLoading,
    error: connectionsError,
    unavailableProviders,
  } = useChatConnections(managed);
  const [nativeBusy, setNativeBusy] = useState(false);
  const [nativeError, setNativeError] = useState('');
  const [activeChannel, setActiveChannel] = useState<ChannelMeta | null>(null);
  const [metaDialogChannel, setMetaDialogChannel] = useState<MetaChannelKind | null>(null);
  const [toggleBusy, setToggleBusy] = useState<Partial<Record<SocialInboxChannel, boolean>>>({});
  const zernioWrite = useRef(false);
  const nativeWrite = useRef(false);
  const latestConfig = useRef(config);
  latestConfig.current = config;
  const zernioBusy = Object.values(toggleBusy).some(Boolean);
  const [toggleError, setToggleError] = useState<Partial<Record<SocialInboxChannel, string>>>({});

  useEffect(() => {
    if (managed) void integrationStatuses.refresh('zernio');
  }, [managed]);

  const reloadConfig = useCallback(() => {
    void reloadCachedConfig();
    if (managed) void integrationStatuses.refresh('zernio', { force: true });
  }, [managed, reloadCachedConfig]);

  const handleUpdated = useCallback((next: SocialInboxConfiguration) => {
    commitConfig(next);
    void integrationStatuses.refresh('zernio');
    void reloadConnections();
  }, [commitConfig, reloadConnections]);

  async function handleToggleChannel(channelId: SocialInboxChannel, nextEnabled: boolean) {
    if (!config?.revision || zernioWrite.current) return;
    zernioWrite.current = true;
    const scope = getMemoryCacheScope();
    const previousConfig = config;
    // 乐观更新当前渠道偏好
    setConfig({
      ...config,
      channelSettings: config.channelSettings.map((entry) =>
        entry.channel === channelId
          ? {
              ...entry,
              configuredEnabled: nextEnabled,
              effectiveEnabled: config.serviceEnabled && nextEnabled,
            }
          : entry,
      ),
    });
    setToggleBusy((prev) => ({ ...prev, [channelId]: true }));
    setToggleError((prev) => ({ ...prev, [channelId]: '' }));
    try {
      const next = await requestAccountOperation('socialInboxChannelUpdate', {
        body: {
          revision: config.revision,
          channel: channelId,
          enabled: nextEnabled,
        },
      });
      if (getMemoryCacheScope() === scope) handleUpdated(next);
    } catch (reason: unknown) {
      if (getMemoryCacheScope() !== scope) return;
      // Do not overwrite an authoritative refresh that completed since this
      // optimistic toggle. A competing write is reconciled from the server.
      if (latestConfig.current?.revision === previousConfig.revision) setConfig(previousConfig);
      const code =
        reason && typeof reason === 'object' && 'code' in reason ? String(reason.code) : '';
      if (code === 'integration_changed') void reloadCachedConfig();
      setToggleError((prev) => ({
        ...prev,
        [channelId]:
          code === 'integration_changed'
            ? '配置已在其他窗口更新，请刷新后重试。'
            : socialInboxError(reason),
      }));
    } finally {
      zernioWrite.current = false;
      setToggleBusy((prev) => ({ ...prev, [channelId]: false }));
    }
  }

  async function handleNativeToggle(enabled: boolean) {
    if (nativeWrite.current) return;
    nativeWrite.current = true;
    const scope = getMemoryCacheScope();
    setNativeBusy(true);
    setNativeError('');
    try {
      await requestAccountOperation('putNativeWebsiteConnection', { body: { enabled } });
      if (getMemoryCacheScope() !== scope) return;
      broadcastChatDirectoryChange();
      const result = await reloadConnections();
      if (result.isError && getMemoryCacheScope() === scope) setNativeError('设置已提交，但暂无法核对最新连接状态，请刷新。');
    } catch {
      if (getMemoryCacheScope() === scope) setNativeError('无法更新独立站聊天状态，请刷新后重试。');
    } finally {
      nativeWrite.current = false;
      setNativeBusy(false);
    }
  }

  return (
    <div className="@container grid min-w-0 gap-4">
      {needsZernioSetup ? (
        <SettingsGroup id="zernio-channel-connection" title="社媒渠道" icon={PlugZap}>
          <SettingsRow title="Zernio" description="选择 Zernio 接入时，先配置该服务；Meta 官方和独立站可单独配置。">
            <Button
              type="button"
              size="sm"
              variant="outline"
              nativeButton={false}
              render={
                <a
                  href={settingsHref}
                  onClick={(event) => {
                    event.preventDefault();
                    navigateTo(settingsHref);
                  }}
                />
              }
            >
              配置 Zernio
            </Button>
          </SettingsRow>
        </SettingsGroup>
      ) : null}

      <div className="grid grid-cols-1 gap-5 @sm:grid-cols-2 @2xl:grid-cols-3">
        {channelDirectory.map((channel) => {
          if (channel.id === 'web') {
            const nativeWebsiteConn = connections.find(
              (c) => c.channel === 'website' && c.provider === 'native_website',
            );
            const nativeUnavailable = Boolean(connectionsError) || (!nativeWebsiteConn && unavailableProviders.includes('native_website'));
            const webReady = managed && Boolean(nativeWebsiteConn?.enabled &&
              nativeWebsiteConn.authorizationState === 'authorized' && nativeWebsiteConn.connectionState === 'connected');
            return (
              <IntegrationCard
                key={channel.id}
                app={{
                  ...channel,
                  connectionStatus: nativeUnavailable ? 'error' : webReady ? 'healthy' : nativeWebsiteConn ? 'disabled' : 'not_connected',
                }}
                statusLabel={nativeUnavailable ? '暂时无法读取' : connectionsLoading ? '正在读取' : webReady ? '已启用' : '未启用'}
                statusDetail={
                  webReady
                    ? '已启用同源消息 API，外部网站聊天组件尚未接入'
                    : '启用同源消息 API；独立站聊天组件需另行接入'
                }
                connectionControls={
                  <>
                    <Button size="sm" type="button" variant="outline" disabled={!managed}
                      onClick={() => void reloadConnections()}>刷新状态</Button>
                    <Switch aria-label="启用独立站聊天" checked={Boolean(nativeWebsiteConn?.enabled)}
                      disabled={!managed || nativeBusy || connectionsLoading || nativeUnavailable}
                      onCheckedChange={(enabled: boolean) => void handleNativeToggle(enabled)} />
                    {nativeError && <small role="alert" className="text-destructive">{nativeError}</small>}
                  </>
                }
              />
            );
          }
          if (!channel.zernio || !isSocialInboxChannel(channel.id)) {
            return (
              <IntegrationCard
                key={channel.id}
                app={{
                  ...channel,
                  connectionStatus: 'unimplemented',
                }}
                statusLabel="暂未接入"
                statusDetail="尚未开放"
                connectionControls={
                  <>
                    <Button size="sm" type="button" variant="outline" disabled>
                      连接
                    </Button>
                    <Switch disabled checked={false} aria-label={`启用 Zernio ${channel.name}`} />
                  </>
                }
              />
            );
          }

          const channelId = channel.id;
          const metaConnections = connections.filter(
            (c) => c.channel === channelId && c.provider === 'meta',
          );
          const supportsMetaOfficial = channelId === 'facebook' || channelId === 'instagram';
          const channelAccounts = (config?.accounts ?? []).filter(
            (account) => account.channel === channelId,
          );
          const authorization = verified?.channels?.[channelId];
          const connectedCount =
            config && !config.accountsUnavailable
              ? channelAccounts.length
              : (authorization?.connectedCount ?? 0);
          const reconnect =
            (authorization?.reconnectCount ?? 0) + (authorization?.parkedCount ?? 0);
          const channelState = config?.channelSettings.find((entry) => entry.channel === channelId);
          const selectedCount = channelState?.selectedAccountCount ?? 0;
          const configuredEnabled = channelState?.configuredEnabled ?? false;
          const hasChannelPresence = connectedCount > 0 || selectedCount > 0 || reconnect > 0;
          const busy = Boolean(toggleBusy[channelId]);
          const rowError = toggleError[channelId];

          let connectionStatus: IntegrationCardApp['connectionStatus'] = 'not_connected';
          let statusLabel = '未连接';
          let statusDetail: string | undefined = '尚未授权账号';

          if (!managed || needsZernioSetup) {
            connectionStatus = 'not_connected';
            statusLabel = '未连接';
            statusDetail = needsZernioSetup ? '请先配置 Zernio 服务' : '尚未授权账号';
          } else if (serviceDisabled || (config && !config.serviceEnabled)) {
            connectionStatus = 'disabled';
            statusLabel = '服务已停用';
            statusDetail = hasChannelPresence
              ? '请先在服务连接中启用 Zernio'
              : 'Zernio 服务已停用';
          } else if (
            zernioState === 'invalid_key' ||
            zernioState === 'insufficient_access' ||
            zernioState === 'billing_required' ||
            zernioState === 'rate_limited' ||
            zernioState === 'unavailable' ||
            config?.accountsUnavailable ||
            unavailableProviders.includes('zernio') || configError
          ) {
            connectionStatus = selectedCount > 0 && configuredEnabled ? 'unverified' : 'error';
            statusLabel = '暂时无法验证';
            statusDetail =
              zernioState === 'invalid_key'
                ? 'Zernio API Key 无效'
                : zernioState === 'rate_limited'
                  ? 'Zernio 请求受限，请稍后重试'
                  : '暂时无法读取渠道账号';
          } else if (zernioEntry?.pending || (configLoading && !config)) {
            connectionStatus = 'unverified';
            statusLabel = '正在读取';
            statusDetail = '正在检查渠道账号…';
          } else if (connectedCount === 0 && selectedCount === 0 && reconnect > 0) {
            connectionStatus = 'auth_expired';
            statusLabel = '需要重新授权';
            statusDetail = `${reconnect} 个账号需重新连接`;
          } else if (connectedCount === 0 && selectedCount === 0) {
            connectionStatus = 'not_connected';
            statusLabel = '未连接';
            statusDetail = '尚未授权账号';
          } else if (!configuredEnabled) {
            connectionStatus = 'disabled';
            statusLabel = '已暂停';
            statusDetail =
              reconnect > 0
                ? `${connectedCount} 个已授权 · ${reconnect} 个异常`
                : `${connectedCount} 个已授权账号`;
          } else if (selectedCount === 0) {
            connectionStatus = 'unverified';
            statusLabel = '未选择账号';
            statusDetail = `已授权 ${connectedCount} 个，请选择收件账号`;
          } else {
            connectionStatus = 'healthy';
            statusLabel = '已启用';
            statusDetail =
              reconnect > 0
                ? `${selectedCount} / ${connectedCount} 个收件账号 · 含 ${reconnect} 个异常`
                : `${selectedCount} / ${connectedCount} 个收件账号`;
          }
          if (supportsMetaOfficial && metaConnections.length > 0) {
            const enabledCount = metaConnections.filter((c) => c.enabled && c.authorizationState === 'authorized' &&
              c.connectionState === 'connected').length;
            const metaLabel = enabledCount ? `已启用 ${enabledCount} 个`
              : metaConnections.some((c) => c.enabled) ? '待验证或重新授权' : '已暂停';
            statusDetail = `Zernio：${statusDetail ?? statusLabel} · Meta 官方：${metaLabel}`;
            if (enabledCount) {
              connectionStatus = 'healthy';
              statusLabel = '已启用';
            } else if (connectionStatus === 'not_connected' && metaConnections.some((c) => c.enabled)) {
              connectionStatus = 'unverified';
              statusLabel = '待验证';
            }
          }

          if (supportsMetaOfficial && managed && !metaConnections.length) {
            const metaLabel = connectionsError || unavailableProviders.includes('meta') ? '暂时无法读取' : connectionsLoading ? '正在读取' : '尚未授权';
            statusDetail = `Zernio：${statusDetail ?? statusLabel} · Meta 官方：${metaLabel}`;
          }

          const showConfigure =
            managed && !needsZernioSetup && (hasChannelPresence || Boolean(config?.accountsUnavailable));
          const canToggle =
            managed &&
            !needsZernioSetup &&
            !serviceDisabled &&
            Boolean(config?.serviceEnabled) &&
            Boolean(config?.revision) &&
            (connectedCount > 0 || selectedCount > 0) &&
            !busy && !zernioBusy;

          return (
            <IntegrationCard
              key={channel.id}
              app={{
                ...channel,
                connectionStatus,
              }}
              statusLabel={statusLabel}
              statusDetail={statusDetail}
              connectionControls={
                <div className="flex w-full flex-col gap-1.5">
                  <div className="flex w-full items-center justify-between gap-2">
                    {showConfigure ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={zernioBusy}
                        onClick={() =>
                          setActiveChannel({
                            id: channelId,
                            name: channel.name,
                            purpose: channel.purpose,
                          })
                        }
                      >
                        配置 Zernio
                      </Button>
                    ) : managed && !needsZernioSetup ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        nativeButton={false}
                        render={
                          <a href="https://zernio.com" target="_blank" rel="noopener noreferrer" />
                        }
                      >
                        连接 Zernio
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={!managed}
                        nativeButton={!managed}
                        render={
                          managed ? (
                            <a
                              href={settingsHref}
                              onClick={(event) => {
                                event.preventDefault();
                                navigateTo(settingsHref);
                              }}
                            />
                          ) : undefined
                        }
                      >
                        连接 Zernio
                      </Button>
                    )}

                    {supportsMetaOfficial && managed ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => setMetaDialogChannel(channelId)}
                      >
                        Meta 官方
                      </Button>
                    ) : null}
                    <Switch
                      checked={configuredEnabled}
                      disabled={!canToggle}
                      onCheckedChange={(on: boolean) => void handleToggleChannel(channelId, on)}
                      aria-label={`启用 Zernio ${channel.name}`}
                    />
                  </div>
                  {rowError ? (
                    <small role="alert" className="text-destructive">
                      {rowError}
                    </small>
                  ) : null}
                </div>
              }
            />
          );
        })}
      </div>

      {activeChannel ? (
        <ChannelConfigurationDialog
          open={Boolean(activeChannel)}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setActiveChannel(null);
          }}
          channel={activeChannel}
          config={config}
          loading={configLoading}
          loadError={configError}
          reconnectCount={
            (verified?.channels?.[activeChannel.id]?.reconnectCount ?? 0) +
            (verified?.channels?.[activeChannel.id]?.parkedCount ?? 0)
          }
          onReload={reloadConfig}
          onUpdated={handleUpdated}
        />
      ) : null}
      {metaDialogChannel ? (
        <MetaChannelDialog
          key={metaDialogChannel}
          open={Boolean(metaDialogChannel)}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setMetaDialogChannel(null);
          }}
          channel={metaDialogChannel}
          onSaved={() => { broadcastChatDirectoryChange(); void reloadConnections(); }}
        />
      ) : null}
    </div>
  );
}
