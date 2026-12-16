import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { PlugZap } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { chatChannelNames } from '@/config/chat-channels';
import { socialInboxError } from '@/features/chat/useSocialInbox';
import { IntegrationCard, type IntegrationCardApp } from '@/features/integrations/IntegrationCard';
import { navigateTo } from '@/lib/browser-navigation';
import { appQueryClient, queryKeys } from '@/lib/query-client';
import { usesLocalAccountApi } from '@/services/auth/account-session';
import {
  requestAccountOperation,
  type SocialInboxChannel,
  type SocialInboxConfiguration,
} from '@/services/http-client';
import { integrationStatuses } from '@/services/integrations/connection-state';
import { SettingsGroup, SettingsRow } from '../components/SettingsGroup';
import { integrationSettingsPath } from '../settings-sections';
import { ChannelConfigurationDialog, type ChannelMeta } from './ChannelConfigurationDialog';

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
    purpose: '连接 Instagram 账号，统一接待私信与评论。',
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
  const managed = live && isSuperAdmin && usesLocalAccountApi;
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

  const [config, setConfig] = useState<SocialInboxConfiguration | undefined>();
  const [configLoading, setConfigLoading] = useState(false);
  const [configError, setConfigError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [activeChannel, setActiveChannel] = useState<ChannelMeta | null>(null);
  const [toggleBusy, setToggleBusy] = useState<Partial<Record<SocialInboxChannel, boolean>>>({});
  const [toggleError, setToggleError] = useState<Partial<Record<SocialInboxChannel, string>>>({});

  useEffect(() => {
    if (managed) void integrationStatuses.refresh('zernio');
  }, [managed]);

  useEffect(() => {
    if (!managed || needsZernioSetup) {
      setConfig(undefined);
      setConfigError('');
      setConfigLoading(false);
      return;
    }
    const controller = new AbortController();
    setConfigLoading(true);
    setConfigError('');
    void requestAccountOperation('socialInboxConfigurationRead', { signal: controller.signal }).then(
      (next) => {
        if (controller.signal.aborted) return;
        setConfig(next);
        setConfigLoading(false);
      },
      (reason: unknown) => {
        if (controller.signal.aborted) return;
        setConfigError(socialInboxError(reason));
        setConfigLoading(false);
      },
    );
    return () => controller.abort();
  }, [managed, needsZernioSetup, attempt, zernioState]);

  const reloadConfig = useCallback(() => {
    setAttempt((prev) => prev + 1);
    if (managed) void integrationStatuses.refresh('zernio');
  }, [managed]);

  const handleUpdated = useCallback((next: SocialInboxConfiguration) => {
    setConfig(next);
    void appQueryClient.invalidateQueries({ queryKey: queryKeys.social.all });
    void integrationStatuses.refresh('zernio');
  }, []);

  async function handleToggleChannel(channelId: SocialInboxChannel, nextEnabled: boolean) {
    if (!config?.revision || toggleBusy[channelId]) return;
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
      const merged: SocialInboxConfiguration =
        next.accounts.length === 0 && config.accounts.length > 0 && !next.accountsUnavailable
          ? { ...next, accounts: config.accounts }
          : next;
      handleUpdated(merged);
    } catch (reason: unknown) {
      // 失败回滚至原状态
      setConfig(previousConfig);
      const code =
        reason && typeof reason === 'object' && 'code' in reason ? String(reason.code) : '';
      setToggleError((prev) => ({
        ...prev,
        [channelId]:
          code === 'integration_changed'
            ? '配置已在其他窗口更新，请刷新后重试。'
            : socialInboxError(reason),
      }));
    } finally {
      setToggleBusy((prev) => ({ ...prev, [channelId]: false }));
    }
  }

  return (
    <div className="@container grid min-w-0 gap-4">
      {needsZernioSetup ? (
        <SettingsGroup id="zernio-channel-connection" title="社媒渠道" icon={PlugZap}>
          <SettingsRow title="Zernio" description="先连接 Zernio 服务，再授权与配置社交渠道。">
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
                    <Switch disabled checked={false} aria-label={`启用 ${channel.name}`} />
                  </>
                }
              />
            );
          }

          const channelId = channel.id;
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
            configError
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

          const showConfigure =
            managed && !needsZernioSetup && (hasChannelPresence || Boolean(config?.accountsUnavailable));
          const canToggle =
            managed &&
            !needsZernioSetup &&
            !serviceDisabled &&
            Boolean(config?.serviceEnabled) &&
            Boolean(config?.revision) &&
            (connectedCount > 0 || selectedCount > 0) &&
            !busy;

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
                        onClick={() =>
                          setActiveChannel({
                            id: channelId,
                            name: channel.name,
                            purpose: channel.purpose,
                          })
                        }
                      >
                        配置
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
                        连接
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
                        连接
                      </Button>
                    )}

                    <Switch
                      checked={configuredEnabled}
                      disabled={!canToggle}
                      onCheckedChange={(on: boolean) => void handleToggleChannel(channelId, on)}
                      aria-label={`启用 ${channel.name}`}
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
    </div>
  );
}
