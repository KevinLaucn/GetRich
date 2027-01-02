import { Spinner } from '@/components/ui/spinner';
import { useEffect, useState } from 'react';
import { CircleAlert, ExternalLink, RefreshCw } from 'lucide-react';
import { Modal } from '@/components/common/Modal';
import { showZernioSettings } from '@/config/integrations';
import { WorkspaceTabs, WorkspaceTabList, WorkspaceTab, WorkspaceTabPanel } from '@/components/common/WorkspaceTabs';
import { useMetaChannelConfiguration, type MetaChannelDialogProps, type MetaChannelKind } from './MetaChannelDialog';
import { Alert, AlertDescription } from '@/components/reui/alert';
import { Badge } from '@/components/reui/badge';
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame';
import { Button } from '@/components/ui/button';
import { DialogFooter } from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import {
  IntegrationDialogIdentity,
  integrationDialogFooter,
} from '@/features/integrations/integration-dialog-chrome';
import { socialInboxError } from '@/hooks/useSocialInbox';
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
  const [edits, setEdits] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [saving, setSaving] = useState(false);
  const busy = saving || Boolean(channelToggle?.busy);
  const [saveError, setSaveError] = useState('');
  const [conflictStale, setConflictStale] = useState(false);

  const accounts = (config?.accounts ?? []).filter((account) => account.channel === channel.id);
  const selectedIds = config?.selectedAccountIds ?? [];
  const channelState = config?.channelSettings.find((entry) => entry.channel === channel.id);

  // 当前渠道已知的选中账号 ID（用于展示及 dirty 比对）
  const persistedChannelIds = selectedIds.filter((id) =>
    accounts.some((account) => account.id === id),
  );
  // 目录可在同一配置版本内变化。只叠加本次明确切换的账号，恢复的绑定沿用服务端选择。
  const selection = accounts
    .filter(({ id }) => edits.get(id) ?? selectedIds.includes(id))
    .map(({ id }) => id);
  const unavailable = Boolean(config?.accountsUnavailable);
  const dirty = unavailable ? edits.size > 0 : accounts.some(({ id }) => edits.has(id));
  const selectedCount = channelState?.selectedAccountCount ?? persistedChannelIds.length;
  const unavailableCount = unavailable ? 0 : Math.max(0, selectedCount - persistedChannelIds.length);
  const totalSelectedCount = dirty && !unavailable
    ? selectedIds.length - selectedCount + selection.length
    : selectedIds.length;
  const limitReached = totalSelectedCount >= MAX_INBOX_ACCOUNTS;
  const canSubmit = Boolean(config?.revision && !busy && !loading && !conflictStale);

  useEffect(() => {
    setEdits(new Map());
    setSaveError('');
    setConflictStale(false);
  }, [open, channel.id, config?.revision]);

  const statusBadge = unavailableCount > 0
    ? '绑定异常'
    : channelState?.effectiveEnabled && persistedChannelIds.length > 0
    ? '已启用'
    : channelState?.configuredEnabled === false
      ? '已暂停'
      : accounts.length > 0
        ? '已授权'
        : '未连接';

  async function save(accountIds: string[]) {
    if (!config?.revision || !canSubmit) return;
    setSaving(true);
    setSaveError('');
    setConflictStale(false);
    try {
      const next = await requestAccountOperation('socialInboxChannelUpdate', {
        body: {
          revision: config.revision,
          channel: channel.id,
          accountIds,
        },
      });
      setEdits(new Map());
      onUpdated(next);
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
      setSaving(false);
    }
  }

  const footer = (
    <DialogFooter className={integrationDialogFooter}>
      <small className="text-muted-foreground">
        {dirty
          ? '有未保存的更改'
          : limitReached
            ? `全局已选 ${totalSelectedCount} / ${MAX_INBOX_ACCOUNTS} 个收件账号`
            : '仅同步选中的账号'}
      </small>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => onOpenChange(false)}>
          关闭
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={!dirty || !canSubmit || unavailable}
          onClick={() => void save(selection)}
        >
          {saving ? (
            <>
              <Spinner aria-hidden="true" />
              正在保存…
            </>
          ) : (
            '保存配置'
          )}
        </Button>
      </div>
    </DialogFooter>
  );

  const content = (
    <div className="integration-form">
      {reconnectCount > 0 ? (
        <Alert variant="warning">
          <CircleAlert aria-hidden="true" />
          <AlertDescription>
            当前渠道有 {reconnectCount} 个账号授权异常或待重新连接，请点击下方「添加账号」前往
            Zernio 处理后重新加载。
          </AlertDescription>
        </Alert>
      ) : null}

      {saveError ? (
        <Alert variant="destructive">
          <CircleAlert aria-hidden="true" />
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            <span>{saveError}</span>
            {conflictStale ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={loading || busy}
                onClick={onReload}
              >
                重新加载
              </Button>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}

      <Frame spacing="sm" className="min-w-0">
        <FrameHeader className="flex-row flex-wrap items-center justify-between gap-2">
          <FrameTitle>收件账号</FrameTitle>
          {loading && !config ? (
            <Skeleton className="h-5 w-12" />
          ) : (
            <Badge variant={statusBadge === '已启用' ? 'success-light' : 'outline'}>
              {statusBadge}
            </Badge>
          )}
        </FrameHeader>
        <FramePanel className="@container min-w-0 p-0">
          {channelToggle && (
            <div className="grid min-w-0 gap-1 px-3 pt-3">
              <div className="flex min-w-0 items-center justify-between gap-3">
                <span className="text-sm font-medium">启用 Zernio 接入</span>
                <Switch
                  checked={channelToggle.checked}
                  disabled={channelToggle.disabled || dirty || busy}
                  aria-label={`启用 Zernio ${channel.name}`}
                  onCheckedChange={channelToggle.onChange}
                />
              </div>
              {dirty && <small className="text-muted-foreground">请先保存收件账号更改。</small>}
              {channelToggle.error && (
                <small role="alert" className="text-destructive">
                  {channelToggle.error}
                </small>
              )}
            </div>
          )}
          <dl>
            {serviceSetupHref ? (
              <SettingsRow title="先配置 Zernio 服务" description="完成服务配置后即可添加账号。">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  nativeButton={false}
                  render={
                    <a
                      href={serviceSetupHref}
                      onClick={
                        onSetupService
                          ? (event) => {
                              event.preventDefault();
                              onSetupService();
                            }
                          : undefined
                      }
                    />
                  }
                >
                  配置 Zernio 服务
                </Button>
              </SettingsRow>
            ) : loading && !config ? (
              <SettingsRow title="正在读取已授权账号" loading>
                <Switch disabled className="ms-auto flex" />
              </SettingsRow>
            ) : loadError && !config ? (
              <SettingsRow title={<span role="alert">{loadError}</span>}>
                <Button type="button" variant="outline" size="sm" disabled={busy} onClick={onReload}>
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
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      {selectedCount > 0 ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={!canSubmit || dirty}
                          onClick={() => void save([])}
                        >
                          清空本渠道绑定
                        </Button>
                      ) : null}
                      <Button type="button" variant="outline" size="sm" disabled={busy} onClick={onReload}>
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
                    <Button type="button" variant="outline" size="sm" disabled={busy} onClick={onReload}>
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
                        className="ms-auto flex"
                        checked={checked}
                        disabled={!canSubmit || unavailable || (!checked && limitReached)}
                        onCheckedChange={(on: boolean) => {
                          setSaveError('');
                          setEdits((previous) => {
                            const next = new Map(previous);
                            if (on === selectedIds.includes(account.id)) next.delete(account.id);
                            else next.set(account.id, on);
                            return next;
                          });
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

                {unavailableCount > 0 ? (
                  <SettingsRow
                    title={`存在 ${unavailableCount} 个已不可用的绑定账号`}
                    description="保存本渠道账号时也会移除不可用绑定。"
                  >
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={!canSubmit || dirty}
                      onClick={() => void save(persistedChannelIds)}
                    >
                      移除不可用绑定
                    </Button>
                  </SettingsRow>
                ) : null}

                <SettingsRow title="添加账号" description={`连接其他 ${channel.name} 账号`}>
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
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
                        <a href="https://zernio.com" target="_blank" rel="noopener noreferrer" />
                      }
                    >
                      添加账号
                      <ExternalLink aria-hidden="true" data-icon="inline-end" />
                    </Button>
                  </div>
                </SettingsRow>
              </>
            )}
          </dl>
        </FramePanel>
      </Frame>
    </div>
  );

  return { content, footer, busy };
}

export function ChannelConfigurationDialog(props: ChannelConfigurationDialogProps) {
  const panel = useZernioChannelConfiguration(props);
  if (!props.open) return null;
  return (
    <Modal
      title={<IntegrationDialogIdentity id={props.channel.id} name={props.channel.name} />}
      close={() => props.onOpenChange(false)}
      bodyLayout="flush"
      width="wide"
      dismissDisabled={panel.busy}
      footer={panel.footer}
    >
      {panel.content}
    </Modal>
  );
}

export function MetaChannelConfigurationDialog(
  props: ChannelConfigurationDialogProps & {
    channel: ChannelMeta & { id: MetaChannelKind };
    readMeta: MetaChannelDialogProps['readConfig'];
    currentMeta: MetaChannelDialogProps['currentConfig'];
    pendingInstagram: boolean;
    onMetaSaved: NonNullable<MetaChannelDialogProps['onSaved']>;
  },
) {
  const [selected, setSelected] = useState<'official' | 'zernio'>('official');
  const official = useMetaChannelConfiguration({
    open: props.open,
    onOpenChange: props.onOpenChange,
    channel: props.channel.id,
    readConfig: props.readMeta,
    currentConfig: props.currentMeta,
    pendingInstagram: props.pendingInstagram,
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
      title={<IntegrationDialogIdentity id={props.channel.id} name={props.channel.name} />}
      close={() => props.onOpenChange(false)}
      bodyLayout="flush"
      width="wide"
      dismissDisabled={busy}
      footer={selected === 'official' ? official.footer : zernio.footer}
    >
      {!showZernioSettings ? official.content : <WorkspaceTabs
        value={selected}
        onValueChange={(value: string) => {
          if (!busy && (value === 'official' || value === 'zernio')) setSelected(value);
        }}
        className="min-w-0"
      >
        <WorkspaceTabList aria-label="聊天接入方式" className="mx-4 mt-4">
          <WorkspaceTab value="official" disabled={busy && selected !== 'official'}>
            官方 API
          </WorkspaceTab>
          <WorkspaceTab value="zernio" disabled={busy && selected !== 'zernio'}>
            Zernio
          </WorkspaceTab>
        </WorkspaceTabList>
        <WorkspaceTabPanel value="official">{official.content}</WorkspaceTabPanel>
        <WorkspaceTabPanel value="zernio">{zernio.content}</WorkspaceTabPanel>
      </WorkspaceTabs>}
    </Modal>
  );
}
