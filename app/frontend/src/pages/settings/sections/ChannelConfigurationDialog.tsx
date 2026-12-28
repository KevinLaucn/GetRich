import { Spinner } from '@/components/ui/spinner';
import { useEffect, useState } from 'react';
import { CircleAlert, ExternalLink, RefreshCw } from 'lucide-react';
import { Modal } from '@/components/common/Modal';
import { WorkspaceTabs, WorkspaceTabList, WorkspaceTab, WorkspaceTabPanel } from '@/components/common/WorkspaceTabs';
import { useMetaChannelConfiguration, type MetaChannelKind } from './MetaChannelDialog';
import { Alert, AlertDescription } from '@/components/reui/alert';
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import {
  IntegrationDialogIdentity,
  integrationDialogFooter,
} from '@/features/integrations/integration-dialog-chrome';
import { socialInboxError } from '@/features/chat/useSocialInbox';
import {
  requestAccountOperation,
  type SocialInboxChannel,
  type SocialInboxConfiguration,
} from '@/services/http-client';
import { SettingsRow } from '../components/SettingsGroup';

const MAX_INBOX_ACCOUNTS = 8;

export interface ChannelMeta {
  id: SocialInboxChannel;
  name: string;
  purpose: string;
}

export interface ChannelConfigurationDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  channel: ChannelMeta;
  config?: SocialInboxConfiguration;
  loading: boolean;
  loadError: string;
  reconnectCount?: number;
  onReload: () => void;
  onUpdated: (nextConfig: SocialInboxConfiguration) => void;
  closeOnSave?: boolean;
  serviceSetupHref?: string;
  onSetupService?: () => void;
  channelToggle?: {
    checked: boolean;
    disabled: boolean;
    busy: boolean;
    error?: string;
    onChange: (enabled: boolean) => void;
  };
}

function useZernioChannelConfiguration({
  open,
  onOpenChange,
  channel,
  config,
  loading,
  loadError,
  reconnectCount = 0,
  onReload,
  onUpdated,
  closeOnSave = true,
  serviceSetupHref,
  onSetupService,
  channelToggle,
}: ChannelConfigurationDialogProps) {
  const [selection, setSelection] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [conflictStale, setConflictStale] = useState(false);

  const accounts = (config?.accounts ?? []).filter((account) => account.channel === channel.id);
  const allAccounts = config?.accounts ?? [];
  const selectedIds = config?.selectedAccountIds ?? [];
  const channelState = config?.channelSettings.find((entry) => entry.channel === channel.id);

  // 当前渠道已知的选中账号 ID（用于展示及 dirty 比对）
  const persistedChannelIds = selectedIds.filter((id) =>
    accounts.some((account) => account.id === id),
  );
  // 其他渠道及当前无法归属的绑定账号数量，用于计算全局 8 个账号上限
  const otherSelectedCount = selectedIds.length - persistedChannelIds.length;
  // 若账号列表已加载成功，检查是否有已绑定但不在当前 Zernio 账号列表里的不可用账号
  const unavailableBoundIds =
    config && !config.accountsUnavailable
      ? selectedIds.filter((id) => !allAccounts.some((account) => account.id === id))
      : [];

  // 每次打开弹窗或切换渠道或远端 revision 变化时，重置局部草稿与错误状态（防跨渠道串扰）
  useEffect(() => {
    if (!open) return;
    setSelection(persistedChannelIds);
    setSaveError('');
    setConflictStale(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, channel.id, config?.revision]);

  const dirty =
    Boolean(config) &&
    (selection.length !== persistedChannelIds.length ||
      selection.some((id) => !persistedChannelIds.includes(id)));

  const totalSelectedCount = otherSelectedCount + selection.length;
  const limitReached = totalSelectedCount >= MAX_INBOX_ACCOUNTS;
  const unavailable = Boolean(config?.accountsUnavailable);
  const statusBadge = channelState?.effectiveEnabled
    ? '已启用'
    : channelState?.configuredEnabled === false
      ? '已暂停'
      : accounts.length > 0
        ? '已授权'
        : '未连接';

  async function save() {
    if (!config?.revision || !dirty || busy) return;
    const activeChannel = channel.id;
    setBusy(true);
    setSaveError('');
    setConflictStale(false);
    try {
      const next = await requestAccountOperation('socialInboxChannelUpdate', {
        body: {
          revision: config.revision,
          channel: activeChannel,
          accountIds: selection,
        },
      });
      // 保留已有 accounts 列表（当本次清空渠道账号时服务端不额外请求 Zernio）
      const merged: SocialInboxConfiguration =
        next.accounts.length === 0 && config.accounts.length > 0 && !next.accountsUnavailable
          ? { ...next, accounts: config.accounts }
          : next;
      onUpdated(merged);
      if (closeOnSave) onOpenChange(false);
    } catch (reason: unknown) {
      const code =
        reason && typeof reason === 'object' && 'code' in reason ? String(reason.code) : '';
      if (code === 'integration_changed') {
        setConflictStale(true);
        setSaveError('配置已在其他窗口更新，请重新加载后再试。');
      } else {
        setSaveError(socialInboxError(reason));
      }
    } finally {
      setBusy(false);
    }
  }

  async function clearChannelBinding() {
    if (!config?.revision || busy) return;
    setBusy(true);
    setSaveError('');
    setConflictStale(false);
    try {
      const next = await requestAccountOperation('socialInboxChannelUpdate', {
        body: {
          revision: config.revision,
          channel: channel.id,
          accountIds: [],
        },
      });
      const merged: SocialInboxConfiguration =
        next.accounts.length === 0 && config.accounts.length > 0 && !next.accountsUnavailable
          ? { ...next, accounts: config.accounts }
          : next;
      onUpdated(merged);
      if (closeOnSave) onOpenChange(false);
    } catch (reason: unknown) {
      const code =
        reason && typeof reason === 'object' && 'code' in reason ? String(reason.code) : '';
      if (code === 'integration_changed') {
        setConflictStale(true);
        setSaveError('配置已在其他窗口更新，请重新加载后再试。');
      } else {
        setSaveError(socialInboxError(reason));
      }
    } finally {
      setBusy(false);
    }
  }

  const footer = (
    <div className={integrationDialogFooter}>
      <small className="text-muted-foreground">
        {dirty
          ? '有未保存的更改'
          : limitReached
            ? `全局已选 ${totalSelectedCount} / ${MAX_INBOX_ACCOUNTS} 个收件账号`
            : '仅同步选中的账号'}
      </small>
      <div className="flex items-center gap-2">
        <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
          取消
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={!dirty || busy || loading}
          onClick={() => void save()}
        >
          {busy ? <><Spinner aria-hidden="true" />正在保存…</> : '保存配置'}
        </Button>
      </div>
    </div>
  );

  const content = (
      <div className="grid gap-4 px-5 py-4">
        <IntegrationDialogIdentity
          id={channel.id}
          name={channel.name}
          purpose={channel.purpose}
          badge={statusBadge}
        />

        {channelToggle ? (
          <div className="grid gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-medium">启用 Zernio 接入</span>
              <Switch
                checked={channelToggle.checked}
                disabled={channelToggle.disabled || dirty || busy}
                aria-label={`启用 Zernio ${channel.name}`}
                onCheckedChange={channelToggle.onChange}
              />
            </div>
            {dirty && <small className="text-muted-foreground">请先保存收件账号更改。</small>}
            {channelToggle.error && <small role="alert" className="text-destructive">{channelToggle.error}</small>}
          </div>
        ) : null}

        {reconnectCount > 0 ? (
          <Alert variant="warning">
            <CircleAlert aria-hidden="true" />
            <AlertDescription>
              当前渠道有 {reconnectCount} 个账号授权异常或待重新连接，请点击下方「添加账号」前往 Zernio 处理后重新加载。
            </AlertDescription>
          </Alert>
        ) : null}

        {saveError ? (
          <Alert variant="error">
            <CircleAlert aria-hidden="true" />
            <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
              <span>{saveError}</span>
              {conflictStale ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={loading}
                  onClick={onReload}
                >
                  重新加载
                </Button>
              ) : null}
            </AlertDescription>
          </Alert>
        ) : null}

        <Frame>
          <FrameHeader>
            <FrameTitle>收件账号</FrameTitle>
          </FrameHeader>
          <FramePanel className="p-0">
            {serviceSetupHref ? (
              <SettingsRow title="先配置 Zernio 服务" description="完成服务配置后即可添加账号。">
                <Button type="button" variant="outline" size="sm" nativeButton={false} render={
                  <a href={serviceSetupHref} onClick={onSetupService ? (event) => {
                    event.preventDefault();
                    onSetupService();
                  } : undefined} />
                }>配置 Zernio 服务</Button>
              </SettingsRow>
            ) : loading && !config ? (
              <SettingsRow title="正在读取已授权账号" loading />
            ) : loadError && !config ? (
              <SettingsRow title={<span role="alert">{loadError}</span>}>
                <Button type="button" variant="outline" size="sm" onClick={onReload}>
                  重新加载
                </Button>
              </SettingsRow>
            ) : (
              <>
                {unavailable ? (
                  <SettingsRow
                    title="暂时无法读取 Zernio 账号"
                    description="已保留原有账号绑定；你仍可清空本渠道绑定或稍后重试。"
                  >
                    <div className="flex items-center gap-2">
                      {persistedChannelIds.length > 0 || unavailableBoundIds.length > 0 ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={busy}
                          onClick={() => void clearChannelBinding()}
                        >
                          清空本渠道绑定
                        </Button>
                      ) : null}
                      <Button type="button" variant="outline" size="sm" onClick={onReload}>
                        重新加载
                      </Button>
                    </div>
                  </SettingsRow>
                ) : null}

                {!unavailable && accounts.length === 0 ? (
                  <SettingsRow
                    title={`暂无已授权的 ${channel.name} 账号`}
                    description="授权完成后点击右侧「重新加载」刷新账号列表。"
                  >
                    <Button type="button" variant="outline" size="sm" onClick={onReload}>
                      重新加载
                    </Button>
                  </SettingsRow>
                ) : null}

                {accounts.map((account) => {
                  const checked = selection.includes(account.id);
                  return (
                    <SettingsRow
                      key={account.id}
                      title={account.label}
                      description={`${channel.name} · 已授权`}
                      labelFor={`channel-account-${account.id}`}
                    >
                      <Switch
                        id={`channel-account-${account.id}`}
                        aria-label={`接收 ${account.label} 的会话`}
                        checked={checked}
                        disabled={busy || (!checked && limitReached)}
                        onCheckedChange={(on: boolean) => {
                          setSaveError('');
                          setSelection((prev) =>
                            on
                              ? prev.includes(account.id)
                                ? prev
                                : [...prev, account.id]
                              : prev.filter((item) => item !== account.id),
                          );
                        }}
                      />
                    </SettingsRow>
                  );
                })}

                {limitReached && accounts.some((account) => !selection.includes(account.id)) ? (
                  <SettingsRow
                    title={`已达全局 ${MAX_INBOX_ACCOUNTS} 个收件账号上限`}
                    description="如需添加新账号，请先取消其他收件账号。"
                  />
                ) : null}

                {unavailableBoundIds.length > 0 ? (
                  <SettingsRow
                    title={`存在 ${unavailableBoundIds.length} 个已不可用的绑定账号`}
                    description="该账号可能已在 Zernio 解除授权。"
                  >
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={busy}
                      onClick={() => void clearChannelBinding()}
                    >
                      移除不可用绑定
                    </Button>
                  </SettingsRow>
                ) : null}

                <SettingsRow
                  title="添加账号"
                  description={`连接其他 ${channel.name} 账号`}
                >
                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label="刷新账号列表"
                      disabled={loading || busy}
                      onClick={onReload}
                    >
                      {loading ? <Spinner aria-hidden="true" /> : <RefreshCw aria-hidden="true" />}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      nativeButton={false}
                      render={
                        <a
                          href="https://zernio.com"
                          target="_blank"
                          rel="noopener noreferrer"
                        />
                      }
                    >
                      添加账号
                      <ExternalLink aria-hidden="true" data-icon="inline-end" />
                    </Button>
                  </div>
                </SettingsRow>
              </>
            )}
          </FramePanel>
        </Frame>
      </div>
  );

  return { content, footer, busy: busy || Boolean(channelToggle?.busy) };
}

export function ChannelConfigurationDialog(props: ChannelConfigurationDialogProps) {
  const panel = useZernioChannelConfiguration(props);
  if (!props.open) return null;
  return (
    <Modal title={`配置 ${props.channel.name}`} close={() => props.onOpenChange(false)} bodyLayout="flush" width="wide" footer={panel.footer}>
      {panel.content}
    </Modal>
  );
}

export function MetaChannelConfigurationDialog(props: ChannelConfigurationDialogProps & {
  channel: ChannelMeta & { id: MetaChannelKind };
  onMetaSaved: () => void;
}) {
  const [selected, setSelected] = useState<'official' | 'zernio'>('official');
  const official = useMetaChannelConfiguration({
    open: props.open,
    onOpenChange: props.onOpenChange,
    channel: props.channel.id,
    onSaved: props.onMetaSaved,
  });
  const zernio = useZernioChannelConfiguration({ ...props, closeOnSave: false });
  const busy = official.busy || zernio.busy;
  useEffect(() => {
    if (props.open) setSelected('official');
  }, [props.open, props.channel.id]);
  if (!props.open) return null;
  return (
    <Modal
      title={`配置 ${props.channel.name}`}
      close={() => props.onOpenChange(false)}
      bodyLayout="flush"
      width="wide"
      footer={selected === 'official' ? official.footer : zernio.footer}
    >
      <WorkspaceTabs
        value={selected}
        onValueChange={(value: string) => {
          if (!busy && (value === 'official' || value === 'zernio')) setSelected(value);
        }}
        className="min-w-0"
      >
        <WorkspaceTabList aria-label="聊天接入方式" className="mx-5 mt-4">
          <WorkspaceTab value="official" disabled={busy && selected !== 'official'}>官方 API</WorkspaceTab>
          <WorkspaceTab value="zernio" disabled={busy && selected !== 'zernio'}>Zernio</WorkspaceTab>
        </WorkspaceTabList>
        <WorkspaceTabPanel value="official">{official.content}</WorkspaceTabPanel>
        <WorkspaceTabPanel value="zernio">{zernio.content}</WorkspaceTabPanel>
      </WorkspaceTabs>
    </Modal>
  );
}
