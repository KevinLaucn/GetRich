import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { PlugZap } from 'lucide-react';
import { notify } from '@/components/common/notifications';
import { Alert, AlertDescription } from '@/components/reui/alert';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { chatChannelNames } from '@/config/chat-channels';
import { showZernioSettings } from '@/config/integrations';
import {
  socialInboxError,
  useChatConnections,
  useSocialInboxConfiguration,
} from '@/hooks/useSocialInbox';
import { IntegrationCard, type IntegrationCardApp } from '@/features/integrations/IntegrationCard';
import { navigateTo } from '@/lib/browser-navigation';
import { broadcastQueryInvalidation, getMemoryCacheScope, queryKeys } from '@/lib/query-client';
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
import { WhatsAppCloudSettings } from './WhatsAppCloudSettings';
import { useChannelControls } from './useChannelControls';

const channelDirectory: Array<{
  id: 'web' | SocialInboxChannel | 'wechat';
  name: string;
  purpose: string;
}> = [
  {
    id: 'web',
    name: chatChannelNames.web,
    purpose: '为独立站提供同源聊天 API。',
  },
  {
    id: 'instagram',
    name: chatChannelNames.instagram,
    purpose: '连接 Instagram 账号，统一接待私信。',
  },
  {
    id: 'facebook',
    name: chatChannelNames.facebook,
    purpose: '连接主页，同步 Messenger 会话。',
  },
  {
    id: 'whatsapp',
    name: 'WhatsApp',
    purpose: '通过 Zernio 连接 WhatsApp Business。',
  },
  {
    id: 'wechat',
    name: chatChannelNames.wechat,
    purpose: '通过微信 Bot 收发私聊文本和指令。',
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
  ['facebook_code_exchange_failed', 'Facebook 授权码交换失败，请核对登录配置和 Facebook 回调地址后重试。'],
  ['facebook_long_token_failed', 'Facebook 短期令牌换取长期令牌失败，请核对应用配置后重新授权。'],
  ['instagram_code_exchange_failed', 'Instagram 授权码交换失败，请核对 Unified Login 配置和 Instagram 回调地址后重试。'],
  ['pages_failed', '无法获取完整的主页和消息授权，请核对主页权限。'],
  ['insufficient_permissions', '账号或消息权限不足，请检查已分享的资产和实际授权。'],
  ['invalid_token', '令牌已失效，请重新授权。'],
  ['subscription_failed', '无法验证消息订阅，请检查 Webhook 和账号消息权限。'],
  ['profile_failed', '无法核实企业或 Instagram 专业账号，请核对配置和已分享的账号。'],
  ['expiry_unverified', '令牌有效，但期限尚未核实，原授权未被替换。请核对系统用户令牌期限后重新授权。'],
  ['facebook_pending_verification', 'Facebook 授权已保存，等待各主页的签名事件。'],
  ['instagram_pending_verification', 'Instagram 授权已保存，可以读取会话。实时接收待验证。'],
]);

export function ChannelSettings({ live, isSuperAdmin }: { live: boolean; isSuperAdmin: boolean }) {
  const managed = live && isSuperAdmin && usesAccountApi;
  const [result, setResult] = useState('');
  useEffect(() => {
    const url = new URL(window.location.href);
    const outcome = url.searchParams.get('meta');
    if (!managed || !outcome || url.searchParams.has('threads')) return;
    setResult(outcome);
    if (outcome === 'facebook_pending_verification' || outcome === 'instagram_pending_verification') {
      const provider = outcome === 'facebook_pending_verification' ? 'meta-facebook' : 'meta-instagram';
      broadcastQueryInvalidation(queryKeys.integrations.provider(getMemoryCacheScope(), provider));
      broadcastChatDirectoryChange();
    }
    url.searchParams.delete('meta');
    navigateTo(url.pathname + url.search + url.hash, { replace: true });
  }, [managed]);
  const snapshot = useSyncExternalStore(
    integrationStatuses.subscribe,
    integrationStatuses.getSnapshot,
  );
  const zernioEntry = showZernioSettings && managed ? snapshot.zernio : undefined;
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
    commitConfig,
    reload: reloadCachedConfig,
  } = useSocialInboxConfiguration(showZernioSettings && managed && !needsZernioSetup);
  const {
    connections,
    reload: reloadConnections,
    loading: connectionsLoading,
    error: connectionsError,
    unavailableProviders,
  } = useChatConnections(managed);
  const controls = useChannelControls(managed, reloadConnections);
  const pendingInstagram = !connectionsLoading && !connectionsError && connections.some((c) =>
    c.provider === 'meta' && c.channel === 'instagram' && c.enabled &&
    c.authorizationState === 'authorized' && c.connectionState === 'pending_verification');
  const [nativeBusy, setNativeBusy] = useState(false);
  const [activeChannel, setActiveChannel] = useState<ChannelMeta | null>(null);
  const [toggleBusy, setToggleBusy] = useState<Partial<Record<SocialInboxChannel, boolean>>>({});
  const zernioWrite = useRef(false);
  const nativeWrite = useRef(false);
  const zernioBusy = Object.values(toggleBusy).some(Boolean);

  useEffect(() => {
    if (showZernioSettings && managed) void integrationStatuses.refresh('zernio');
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
    if (!showZernioSettings || !managed || serviceDisabled || !config?.serviceEnabled || !config.revision || zernioWrite.current) return;
    zernioWrite.current = true;
    const scope = getMemoryCacheScope();
    // commitConfig also persists the configuration. Only commit a confirmed write.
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
      const code =
        reason && typeof reason === 'object' && 'code' in reason ? String(reason.code) : '';
      notify.error({
        title: `无法更新 ${chatChannelNames[channelId]} 渠道状态`,
        scopeKey: scope,
        description:
          code === 'integration_changed'
            ? '配置已在其他窗口更新，请刷新后重试。'
            : socialInboxError(reason),
      });
      await Promise.all([reloadCachedConfig(), reloadConnections()]);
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

      {!showZernioSettings && managed && connections.some((row) => row.provider === 'zernio' && row.enabled) && (
        <Alert>
          <AlertDescription>已绑定的其他渠道账号保留原接入方式和会话记录。配置官方账号不会迁移或替换现有连接。</AlertDescription>
        </Alert>
      )}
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
                statusLabel={!managed ? '仅管理员可配置' : nativeUnavailable ? '暂时无法读取' : connectionsLoading ? '正在读取' : webReady ? '已启用' : '未启用'}
                statusDetail={nativeUnavailable ? '请刷新后重试' : '网页组件需单独接入'}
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
            const wechat = controls.wechat;
            const bound = Boolean(wechat.data?.accounts.length);
            const enabled = bound && Boolean(wechat.data?.enabled);
            const accounts = connections.filter((item) => item.provider === 'wechat_ilink');
            const available = accounts.filter((item) => item.enabled &&
              item.authorizationState === 'authorized' && item.connectionState === 'connected');
            const unavailable = wechat.error || connectionsError || unavailableProviders.includes('wechat_ilink');
            const status = unavailable ? 'error' : bound && !enabled ? 'disabled' : enabled && available.length ? 'healthy' :
              accounts.some((item) => item.authorizationState === 'expired') ? 'auth_expired' :
              accounts.some((item) => item.enabled) ? 'unverified' : accounts.length ? 'disabled' : 'not_connected';
            return (
              <IntegrationCard
                key={channel.id}
                app={{ ...channel, connectionStatus: status }}
                statusLabel={connectionsLoading || wechat.loading ? '正在读取' : undefined}
                statusDetail={!managed ? '仅管理员可配置' : unavailable ? '无法读取微信账号'
                  : bound && !enabled ? '已暂停微信 Bot，保留绑定'
                  : bound ? `${available.length} / ${wechat.data?.accounts.length} 个账号可用` : '在集成中扫码绑定'}
                connectionControls={
                  <>
                    <Button size="sm" type="button" variant="outline" disabled={!managed || wechat.busy}
                      onClick={() => navigateTo(integrationSettingsPath('wechat-bot'))}>配置微信 Bot</Button>
                    <Switch aria-label="启用微信 Bot" checked={enabled}
                      disabled={!bound || wechat.disabled}
                      aria-busy={wechat.loading || wechat.busy}
                      onCheckedChange={wechat.toggle} />
                  </>
                }
              />
            );
          }
          if (channel.id === 'whatsapp' && !showZernioSettings) {
            return <WhatsAppCloudSettings key={channel.id} managed={managed} connections={connections} reloadConnections={reloadConnections} />;
          }
          if (!isSocialInboxChannel(channel.id)) return null;

          const channelId = channel.id;
          const metaConnections = connections.filter(
            (c) => c.channel === channelId && c.provider === 'meta',
          );
          const supportsMetaOfficial = channelId === 'facebook' || channelId === 'instagram';
          const meta = supportsMetaOfficial ? controls[channelId] : null;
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
          const selectedAvailable = channelAccounts.filter((account) => config?.selectedAccountIds.includes(account.id)).length;
          const configuredEnabled = channelState?.configuredEnabled ?? false;
          const hasChannelPresence = connectedCount > 0 || selectedCount > 0 || reconnect > 0;
          const showZernio = showZernioSettings && (!meta || hasChannelPresence);
          const showMeta = meta && (!showZernio || meta.data?.configured || metaConnections.length > 0 || meta.loading || meta.error);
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
          } else if (selectedCount > selectedAvailable) {
            connectionStatus = 'error';
            statusLabel = '绑定异常';
            statusDetail = `${selectedCount - selectedAvailable} 个已绑定账号不可用，请检查收件账号`;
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
          if (showMeta && meta) {
            const enabledCount = metaConnections.filter((c) => c.enabled && c.authorizationState === 'authorized' &&
              c.connectionState === 'connected').length;
            const pending = metaConnections.some((c) => c.enabled && c.authorizationState === 'authorized' &&
              c.connectionState === 'pending_verification');
            const instagramReadAvailable = channelId === 'instagram' && pendingInstagram;
            const issues = new Set(metaConnections.filter((c) => c.enabled).map((c) => c.authorizationState));
            const summary = [
              enabledCount ? `${enabledCount} 个账号可用` : '',
              issues.has('insufficient_permissions') ? '权限不足' : '',
              issues.has('expired') ? '授权到期' : '',
              issues.has('unavailable') ? '授权不可用，请重新授权' : '',
              pending ? (instagramReadAvailable ? '实时接收待验证' : '待验签') : '',
            ].filter(Boolean).join('、');
            const zernioLabel = statusLabel;
            const zernioHealthy = showZernio && connectionStatus === 'healthy';
            if (!managed || (!meta.data?.configured && !meta.loading && !meta.error)) {
              connectionStatus = 'not_connected';
              statusLabel = managed ? '未配置' : '仅管理员可配置';
              statusDetail = managed ? '请先配置 Meta 官方接入' : 'Meta 官方接入';
            } else if (meta.loading || connectionsLoading) {
              connectionStatus = 'unverified';
              statusLabel = '正在读取';
              statusDetail = '正在检查官方账号…';
            } else if (meta.error || connectionsError ||
              (!enabledCount && issues.has('unavailable') && unavailableProviders.includes('meta'))) {
              connectionStatus = 'error';
              statusLabel = '读取失败';
              statusDetail = '请刷新后重试';
            } else if (!meta.data?.enabled) {
              connectionStatus = 'disabled';
              statusLabel = '已暂停';
              statusDetail = meta.data?.hasAccessToken ? '已保留官方账号授权' : '启用后可授权官方账号';
            } else if (!meta.data.hasAccessToken && issues.has('expired')) {
              connectionStatus = 'auth_expired';
              statusLabel = '授权到期';
              statusDetail = '请在配置中重新授权';
            } else if (!meta.data.hasAccessToken && meta.data.grants.length) {
              connectionStatus = 'error';
              statusLabel = '授权不可用';
              statusDetail = '请在配置中重新授权';
            } else if (!meta.data.hasAccessToken) {
              connectionStatus = 'not_connected';
              statusLabel = '尚未授权';
              statusDetail = '请在配置中连接官方账号';
            } else {
              connectionStatus = enabledCount ? 'healthy' : issues.has('expired') ? 'auth_expired' : 'unverified';
              statusLabel = enabledCount ? '已启用' : instagramReadAvailable ? '已授权，可读取' :
                issues.has('expired') ? '授权到期' : '待验证';
              statusDetail = summary || '等待官方账号验证';
            }
            if (showZernio) {
              const metaLabel = connectionStatus === 'unverified' || connectionStatus === 'healthy'
                ? statusDetail : statusLabel;
              statusDetail = `Meta：${metaLabel} · Zernio：${zernioLabel}`;
              if (zernioHealthy) {
                connectionStatus = 'healthy';
                statusLabel = '已启用';
              }
            }
          }

          const zernioEnabled = Boolean(!serviceDisabled && config?.serviceEnabled && channelState?.effectiveEnabled);
          const canToggle =
            managed &&
            !configError &&
            !needsZernioSetup &&
            !serviceDisabled &&
            Boolean(config?.serviceEnabled) &&
            Boolean(config?.revision) &&
            (connectedCount > 0 || selectedCount > 0 || zernioEnabled) &&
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
                <>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={!managed || zernioBusy || meta?.busy}
                    onClick={() => setActiveChannel({
                      id: channelId,
                      name: channel.name,
                      purpose: channel.purpose,
                    })}
                  >
                    配置
                  </Button>
                  <div className="ms-auto flex flex-wrap items-center justify-end gap-3 text-xs text-muted-foreground">
                    {showMeta && meta && (
                      <label className="flex items-center gap-2">
                        {showZernio && 'Meta'}
                        <Switch
                          size={showZernio ? 'sm' : 'default'}
                          aria-label={`启用 Meta ${channel.name}`}
                          checked={Boolean(meta.data?.configured && meta.data.enabled)}
                          disabled={!meta.data?.configured || meta.disabled}
                          aria-busy={meta.loading || meta.busy}
                          onCheckedChange={meta.toggle}
                        />
                      </label>
                    )}
                    {showZernio && (
                      <label className="flex items-center gap-2">
                        {supportsMetaOfficial && 'Zernio'}
                        <Switch
                          size={showMeta ? 'sm' : 'default'}
                          checked={zernioEnabled}
                          disabled={!canToggle}
                          aria-busy={busy || configLoading}
                          onCheckedChange={(on: boolean) => void handleToggleChannel(channelId, on)}
                          aria-label={`启用 Zernio ${channel.name}`}
                        />
                      </label>
                    )}
                  </div>
                </>
              }
            />
          );
        })}
        <ThreadsSettings managed={managed} />
      </div>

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
              readMeta={controls[channelId].reload}
              currentMeta={controls[channelId].data}
              pendingInstagram={channelId === 'instagram' && pendingInstagram}
              onMetaSaved={controls[channelId].refresh}
              channelToggle={{
                checked: Boolean(!serviceDisabled && config?.serviceEnabled && channelState?.effectiveEnabled),
                disabled: !managed || Boolean(configError) || needsZernioSetup || serviceDisabled || !config?.serviceEnabled
                  || !config?.revision || (!channelState?.effectiveEnabled && connectedCount === 0 && selectedCount === 0)
                  || busy || zernioBusy,
                busy,
                onChange: (nextEnabled) => void handleToggleChannel(channelId, nextEnabled),
              }}
            />
          );
        }
        return showZernioSettings ? <ChannelConfigurationDialog key={activeChannel.id} {...props} /> : null;
      })()}
    </div>
  );
}
