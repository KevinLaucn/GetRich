import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { PlugZap } from 'lucide-react';
import { notify } from '@/components/common/notifications';
import { Alert, AlertDescription } from '@/components/reui/alert';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { chatChannelNames } from '@/config/chat-channels';
import {
  socialInboxError,
  useChatConnections,
  useSocialInboxConfiguration,
} from '@/hooks/useSocialInbox';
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
import { ChannelConfigurationDialog, MetaChannelConfigurationDialog, type ChannelMeta } from './ChannelConfigurationDialog';
import { ThreadsSettings } from './ThreadsSettings';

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
    purpose: '通过微信 Bot 收发绑定账号的私聊文本和指令。',
  },
];

function isSocialInboxChannel(id: string): id is SocialInboxChannel {
  return id === 'instagram' || id === 'facebook' || id === 'whatsapp';
}

const metaResults = new Map([
  ['denied', '已取消 Meta 授权。'],
  ['state_expired', '本次授权已失效，请从当前浏览器重新发起。'],
  ['configuration_changed', '应用配置已更改，请刷新后重新授权。'],
  ['exchange_failed', '换取令牌失败，请核对应用密钥和 OAuth 回调地址。'],
  ['pages_failed', '无法获取完整的主页和消息授权，请核对主页权限。'],
  ['insufficient_permissions', '账号或消息权限不足，请检查已分享的资产和实际授权。'],
  ['invalid_token', '令牌已失效，请重新授权。'],
  ['subscription_failed', '无法验证消息订阅，请检查 Webhook 和账号消息权限。'],
  ['profile_failed', '无法核实企业或 Instagram 专业账号，请核对配置和已分享的账号。'],
  ['expiry_unverified', '令牌有效，但期限尚未核实，原授权未被替换。请核对系统用户令牌期限后重新授权。'],
  ['facebook_pending_verification', 'Facebook 授权已保存，等待各主页的签名事件。'],
  ['instagram_pending_verification', 'Instagram 授权已保存，等待各账号的签名事件。'],
]);

export function ChannelSettings({ live, isSuperAdmin }: { live: boolean; isSuperAdmin: boolean }) {
  const managed = live && isSuperAdmin && usesAccountApi;
  const [result, setResult] = useState('');
  useEffect(() => {
    const url = new URL(window.location.href);
    const outcome = url.searchParams.get('meta');
    if (!managed || !outcome || url.searchParams.has('threads')) return;
    setResult(outcome);
    url.searchParams.delete('meta');
    navigateTo(url.pathname + url.search + url.hash, { replace: true });
  }, [managed]);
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
  const [activeChannel, setActiveChannel] = useState<ChannelMeta | null>(null);
  const [toggleBusy, setToggleBusy] = useState<Partial<Record<SocialInboxChannel, boolean>>>({});
  const zernioWrite = useRef(false);
  const nativeWrite = useRef(false);
  const latestConfig = useRef(config);
  latestConfig.current = config;
  const zernioBusy = Object.values(toggleBusy).some(Boolean);

  useEffect(() => {
    if (managed) void integrationStatuses.refresh('zernio');
  }, [managed]);

  const reloadConfig = useCallback(() => {
    void reloadCachedConfig();
    if (managed) void integrationStatuses.refresh('zernio', { force: true });
  }, [managed, reloadCachedConfig]);

  const handleUpdated = useCallback((next: SocialInboxConfiguration) => {
    // 开关切换或清空绑定时，PATCH 不会重新拉取目录，不能将空响应当作账号全部失效。
    const updated = config && !next.accounts.length && !next.accountsUnavailable
      ? { ...next, accounts: config.accounts, accountsUnavailable: config.accountsUnavailable }
      : next;
    commitConfig(updated);
    void integrationStatuses.refresh('zernio');
    void reloadConnections();
  }, [commitConfig, config, reloadConnections]);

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
      notify.error({
        title: `无法更新 ${chatChannelNames[channelId]} 渠道状态`,
        description:
          code === 'integration_changed'
            ? '配置已在其他窗口更新，请刷新后重试。'
            : socialInboxError(reason),
      });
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
    try {
      await requestAccountOperation('putNativeWebsiteConnection', { body: { enabled } });
      if (getMemoryCacheScope() !== scope) return;
      broadcastChatDirectoryChange();
      const result = await reloadConnections();
      if (result.isError) notify.warning({
        title: '设置已提交，但暂无法核对最新连接状态，请刷新。',
        scopeKey: scope,
        placement: 'corner',
      });
    } catch {
      notify.error({ title: '无法更新独立站聊天状态，请刷新后重试。', scopeKey: scope });
    } finally {
      nativeWrite.current = false;
      setNativeBusy(false);
    }
  }

  return (
    <div className="@container grid min-w-0 gap-4">
      {managed && result && (
        <Alert variant={metaResults.has(result) && result.endsWith('_pending_verification') ? 'success' : 'destructive'}>
          <AlertDescription>{metaResults.get(result) ?? '未完成 Meta 授权，请核对配置后重试。'}</AlertDescription>
        </Alert>
      )}
      {needsZernioSetup ? (
        <SettingsGroup id="zernio-channel-connection" title="社媒渠道" icon={PlugZap}>
          <SettingsRow title="Zernio" description="使用 Zernio 接入的渠道需先配置此服务。">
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
                  </>
                }
              />
            );
          }
          if (channel.id === 'wechat') {
            const accounts = connections.filter((item) => item.provider === 'wechat_ilink');
            const available = accounts.filter((item) => item.enabled &&
              item.authorizationState === 'authorized' && item.connectionState === 'connected');
            const unavailable = connectionsError || unavailableProviders.includes('wechat_ilink');
            const status = unavailable ? 'error' : available.length ? 'healthy' :
              accounts.some((item) => item.authorizationState === 'expired') ? 'auth_expired' :
              accounts.some((item) => item.enabled) ? 'unverified' : accounts.length ? 'disabled' : 'not_connected';
            return (
              <IntegrationCard
                key={channel.id}
                app={{ ...channel, connectionStatus: status }}
                statusLabel={connectionsLoading ? '正在读取' : undefined}
                statusDetail={!managed ? '仅管理员可配置' : unavailable ? '无法读取微信账号'
                  : accounts.length ? `${available.length} / ${accounts.length} 个账号可用` : '在集成中扫码绑定'}
                connectionControls={
                  <Button size="sm" type="button" variant="outline" disabled={!managed}
                    onClick={() => navigateTo(integrationSettingsPath('wechat-bot'))}>配置微信 Bot</Button>
                }
              />
            );
          }
          if (!channel.zernio || !isSocialInboxChannel(channel.id)) return null;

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
            const issues = new Set(metaConnections.filter((c) => c.enabled).map((c) => c.authorizationState));
            const metaLabel = [
              enabledCount ? `已启用 ${enabledCount} 个` : '',
              issues.has('insufficient_permissions') ? '权限不足' : '',
              issues.has('expired') ? '授权到期' : '',
              issues.has('unavailable') ? '授权不可用，请重新授权' : '',
              metaConnections.some((c) => c.enabled && c.authorizationState === 'authorized' &&
                c.connectionState === 'pending_verification') ? '待验签' : '',
            ].filter(Boolean).join('、') || (issues.size ? '待验证' : '已暂停');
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
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={!managed || zernioBusy}
                      onClick={() => setActiveChannel({
                        id: channelId,
                        name: channel.name,
                        purpose: channel.purpose,
                      })}
                    >
                      配置
                    </Button>
                    {!supportsMetaOfficial && (
                      <Switch
                        checked={configuredEnabled}
                        disabled={!canToggle}
                        onCheckedChange={(on: boolean) => void handleToggleChannel(channelId, on)}
                        aria-label={`启用 Zernio ${channel.name}`}
                      />
                    )}
                  </div>
                </div>
              }
            />
          );
        })}
      </div>

      {managed && <ThreadsSettings />}

      {managed && activeChannel && (() => {
        const props = {
          open: true,
          onOpenChange: (nextOpen: boolean) => {
            if (!nextOpen) setActiveChannel((current) => current === activeChannel ? null : current);
          },
          channel: activeChannel,
          config,
          loading: configLoading,
          loadError: configError,
          reconnectCount: (verified?.channels?.[activeChannel.id]?.reconnectCount ?? 0)
            + (verified?.channels?.[activeChannel.id]?.parkedCount ?? 0),
          onReload: reloadConfig,
          onUpdated: handleUpdated,
          serviceSetupHref: needsZernioSetup ? settingsHref : undefined,
          onSetupService: () => { setActiveChannel(null); navigateTo(settingsHref); },
        };
        if (activeChannel.id === 'facebook' || activeChannel.id === 'instagram') {
          const channelId = activeChannel.id;
          const channelState = config?.channelSettings.find((entry) => entry.channel === channelId);
          const connectedCount = config && !config.accountsUnavailable
            ? config.accounts.filter((account) => account.channel === channelId).length
            : (verified?.channels?.[channelId]?.connectedCount ?? 0);
          const selectedCount = channelState?.selectedAccountCount ?? 0;
          const busy = Boolean(toggleBusy[channelId]);
          return (
            <MetaChannelConfigurationDialog
              key={channelId}
              {...props}
              channel={{ ...activeChannel, id: channelId }}
              onMetaSaved={() => { broadcastChatDirectoryChange(); void reloadConnections(); }}
              channelToggle={{
                checked: channelState?.configuredEnabled ?? false,
                disabled: !managed || needsZernioSetup || serviceDisabled || !config?.serviceEnabled
                  || !config?.revision || (connectedCount === 0 && selectedCount === 0)
                  || busy || zernioBusy,
                busy,
                onChange: (nextEnabled) => void handleToggleChannel(channelId, nextEnabled),
              }}
            />
          );
        }
        return <ChannelConfigurationDialog key={activeChannel.id} {...props} />;
      })()}
    </div>
  );
}
