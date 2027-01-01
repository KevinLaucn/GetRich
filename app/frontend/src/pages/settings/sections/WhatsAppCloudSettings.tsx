import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Modal } from '@/components/common/Modal';
import { WorkspaceInput } from '@/components/common/WorkspaceField';
import { WorkspaceSecretInput } from '@/components/common/WorkspaceSecretInput';
import { WorkspaceTabs, WorkspaceTabList, WorkspaceTab, WorkspaceTabPanel } from '@/components/common/WorkspaceTabs';
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame';
import { Button } from '@/components/ui/button';
import { DialogFooter } from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { IntegrationCard } from '@/features/integrations/IntegrationCard';
import { IntegrationDialogIdentity, integrationDialogFooter } from '@/features/integrations/integration-dialog-chrome';
import { getMemoryCacheScope, queryKeys, subscribeCacheScope } from '@/lib/query-client';
import type { ChannelConnection, WhatsAppCloudConfiguration } from '@/services/http-client';
import { fetchWhatsAppConfig, saveWhatsAppConfig, verifyWhatsAppConfig } from '@/services/integrations/whatsapp';
import { useChannelControl } from './useChannelControls';
import { useWhatsAppAction } from './useWhatsAppAction';
import { WhatsAppTemplates } from './WhatsAppTemplates';

function useCloud(managed: boolean, reload: () => Promise<unknown>) {
  return useChannelControl(managed, reload, 'meta-whatsapp', 'WhatsApp', fetchWhatsAppConfig,
    (enabled, expectedRevision) => saveWhatsAppConfig({ enabled, expectedRevision }));
}

export function WhatsAppCloudSettings({ managed, connections, reloadConnections }: {
  managed: boolean; connections: readonly ChannelConnection[]; reloadConnections: () => Promise<unknown>;
}) {
  const scope = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope);
  const [opened, setOpened] = useState<string | null>(null);
  const control = useCloud(managed, reloadConnections);
  const { data, loading, error } = control;
  // Keep uncertain sends across dialog navigation only within this settings session.
  // A new account, access level or configuration must never reuse the previous IDs.
  const attempts = useMemo(() => new Map<string, string>(), [scope, managed, data?.revision]);
  const client = useQueryClient();
  const current = connections.find(c => c.provider === 'meta' && c.channel === 'whatsapp' &&
    c.providerIntegrationRef === 'meta-whatsapp' && c.providerAccountId === data?.phoneId);
  // A signed event or Graph rejection can change the binding without editing the configuration.
  const outOfSync = !!current && (current.enabled !== data?.enabled || (current.enabled && (
    (current.authorizationState === 'authorized') !== data?.verified ||
    (current.connectionState === 'connected') !== data?.connected)));
  useEffect(() => {
    if (managed && outOfSync && scope === getMemoryCacheScope()) {
      void client.invalidateQueries({ queryKey: queryKeys.integrations.provider(scope, 'meta-whatsapp'), exact: true });
    }
  }, [client, managed, scope, outOfSync, current?.configurationRevision, current?.connectionState, current?.authorizationState]);
  const enabled = !!data?.enabled && data.hasCredentials;
  const label = !managed ? '仅管理员可配置' : error ? '读取失败' : loading ? '正在读取'
    : !data?.hasCredentials ? '未配置' : !enabled ? '已暂停' : !data.verified ? '请更新令牌或核对号码' : data.connected ? '已连接' : '待验签';
  return <>
    <IntegrationCard app={{ id: 'whatsapp', name: 'WhatsApp', purpose: '通过官方 Cloud API 收发消息、管理模板。',
      connectionStatus: error ? 'error' : loading ? 'unverified' : !data?.hasCredentials ? 'not_connected'
        : !enabled ? 'disabled' : !data.verified ? 'auth_expired' : data.connected ? 'healthy' : 'unverified' }}
      statusLabel={label} statusDetail={!managed || loading ? undefined : error ? '请重新读取配置'
        : data?.displayNumber || (data?.hasCredentials ? '启用后核对号码' : '请先配置官方接入')}
      connectionControls={<>
        <Button size="sm" variant="outline" disabled={!managed || control.busy} onClick={() => setOpened(scope)}>配置</Button>
        <Switch aria-label="启用 WhatsApp 官方接入" checked={enabled} disabled={control.disabled || !data?.hasCredentials}
          onCheckedChange={control.toggle} aria-busy={loading || control.busy} />
      </>} />
    {managed && opened === scope && <CloudDialog scope={scope} control={control} status={label} attempts={attempts} close={() => setOpened(null)} />}
  </>;
}

const secrets = [
  ['accessToken', 'waAccessToken', '访问令牌'],
  ['appSecret', 'waAppSecret', 'App Secret'],
  ['verifyToken', 'waVerifyToken', 'Webhook 验证令牌'],
] as const;

function CloudDialog({ scope, control, status, attempts, close }: {
  scope: string; control: ReturnType<typeof useCloud>; status: string; attempts: Map<string, string>; close: () => void;
}) {
  const action = useWhatsAppAction(scope, control.refresh);
  const [tab, setTab] = useState('official');
  const [draft, setDraft] = useState<WhatsAppCloudConfiguration | null>(null);
  const [keys, setKeys] = useState({ accessToken: '', appSecret: '', verifyToken: '' });
  const [disconnect, setDisconnect] = useState(false);
  const config = draft ?? control.data;
  const conflict = !!draft && draft.revision !== control.data?.revision;
  const blocked = conflict || control.error || action.busy;
  const locked = blocked || disconnect;
  const canSave = draft && /^\d{1,32}$/.test(draft.phoneId) && /^\d{1,32}$/.test(draft.wabaId)
    && (!draft.testRecipient || /^\+?[1-9]\d{5,14}$/.test(draft.testRecipient))
    && (draft.hasCredentials || Object.values(keys).every(key => key.trim()));
  const ready = config?.verified && config.enabled && config.revision && !draft && !control.error;
  const fieldSkeleton = <Skeleton className="h-8 w-full" />;
  function refreshStatus() {
    if (!config || draft || locked) return;
    if (!ready || !config.revision) {
      action.clearError();
      void control.refresh();
      return;
    }
    const revision = config.revision;
    void action.run(async signal => {
      const verified = await verifyWhatsAppConfig(revision, signal);
      await control.refresh(verified);
    }, action.clearError, '暂时无法验证，请稍后重试。当前显示的是上次状态。');
  }
  function save() {
    if (!config || blocked || (!disconnect && !canSave)) return;
    const expectedRevision = config.revision ?? null;
    void action.run(async signal => {
      const updated = await saveWhatsAppConfig(disconnect ? { expectedRevision, enabled: false, disconnect: true } : {
        expectedRevision, enabled: config.enabled, wabaId: config.wabaId, phoneId: config.phoneId,
        testRecipient: config.testRecipient, accessToken: keys.accessToken.trim() || null,
        appSecret: keys.appSecret.trim() || null, verifyToken: keys.verifyToken.trim() || null,
      }, signal);
      await control.refresh(updated);
    }, close, '保存失败，请核对配置和号码归属后重新读取。');
  }
  return <Modal title={<IntegrationDialogIdentity id="whatsapp" name="WhatsApp" />} width="wide" bodyLayout="flush"
    close={close} dismissDisabled={action.busy} footer={<DialogFooter className={integrationDialogFooter}>
      <span role="status" className="text-xs text-muted-foreground">
        {action.busy ? '正在处理…' : disconnect ? '断开当前工作区的官方接入，保留历史会话。' : draft ? '有未保存的修改'
          : [status, config?.displayNumber].filter(Boolean).join(' · ')}
      </span>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="ghost" disabled={action.busy} onClick={close}>关闭</Button>
        {tab === 'official' && <Button size="sm" disabled={blocked || (!disconnect && !canSave)} onClick={save}>
          {disconnect ? '确认断开' : '保存配置'}
        </Button>}
      </div>
    </DialogFooter>}>
    <WorkspaceTabs value={tab} onValueChange={(value: string) => { action.clearError(); setTab(value); }} className="min-w-0">
      <WorkspaceTabList aria-label="WhatsApp 设置" className="mx-4 mt-4">
        <WorkspaceTab value="official" disabled={action.busy}>官方接入</WorkspaceTab>
        <WorkspaceTab value="templates" disabled={!ready || action.busy}>消息模板</WorkspaceTab>
      </WorkspaceTabList>
      <div className="integration-form">
        {(action.error || conflict) && <span role="alert" className="text-sm text-destructive">
          {conflict ? '配置已变更，请关闭后重新打开。' : action.error}
        </span>}
        {control.error && <Button size="sm" variant="outline" onClick={() => void control.refresh()}>重新读取配置</Button>}
        <WorkspaceTabPanel value="official">
          <Frame spacing="sm" className="min-w-0" aria-busy={control.loading}>
            <FrameHeader className="flex-row items-center justify-between gap-2">
              <FrameTitle>连接配置</FrameTitle>
              {config ? <Switch aria-label="启用 WhatsApp Cloud API" checked={config.enabled} disabled={locked}
                onCheckedChange={(enabled: boolean) => setDraft({ ...config, enabled })} />
                : control.loading && <Skeleton className="h-4 w-8 shrink-0 rounded-full" />}
            </FrameHeader>
            {(config || control.loading) && <FramePanel className="grid min-w-0 gap-3">
              {([['wabaId', 'waWabaId', '业务账号 ID'], ['phoneId', 'waPhoneId', '电话号码 ID'],
                ['testRecipient', 'waTestRecipient', '测试接收号码']] as const).map(([field, id, label]) =>
                <div key={id} className="integration-form-row">
                  <label htmlFor={id}>{label}</label>
                  {config ? <WorkspaceInput id={id} inputMode="tel" disabled={locked || (config.hasCredentials && field !== 'testRecipient')}
                    value={config[field]} appearance="surface" className="h-8 px-2.5" autoComplete="off"
                    placeholder={field === 'testRecipient' ? '选填，含国家码，仅限已同意的测试号码' : field === 'wabaId' ? 'WhatsApp Business Account ID' : 'Phone Number ID'}
                    onChange={event => setDraft({ ...config, [field]: event.currentTarget.value.trim() })} /> : fieldSkeleton}
                </div>)}
              {secrets.map(([field, id, label]) => <div key={id} className="integration-form-row">
                <label htmlFor={id}>{label}</label>
                {config ? <WorkspaceSecretInput id={id} label={label} appearance="surface" disabled={locked} value={keys[field]}
                  placeholder={config.hasCredentials ? '已保存，留空保留' : '输入' + label}
                  onChange={value => { setDraft(config); setKeys({ ...keys, [field]: value }); }} /> : fieldSkeleton}
              </div>)}
              <div className="integration-form-row">
                <label htmlFor="waCallback">回调地址</label>
                {config ? <WorkspaceInput id="waCallback" appearance="surface" readOnly className="h-8 px-2.5" value={config.webhookUrl}
                  onFocus={event => event.currentTarget.select()} /> : fieldSkeleton}
              </div>
              <small className="text-muted-foreground">请在 Meta 订阅业务账号的 messages 事件。开启时核对号码归属，收到有效事件后显示已连接。测试发送会向平台提交消息，请仅填写获准的号码。</small>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="outline" disabled={!config || !!draft || locked} onClick={refreshStatus}>刷新状态</Button>
                {config?.hasCredentials && <Button size="sm" variant="ghost" disabled={blocked || (!!draft && !disconnect)}
                  onClick={() => { setDraft(disconnect ? null : config); setDisconnect(!disconnect); }}>
                  {disconnect ? '取消断开' : '断开接入'}
                </Button>}
              </div>
            </FramePanel>}
          </Frame>
        </WorkspaceTabPanel>
        <WorkspaceTabPanel value="templates">
          {tab === 'templates' && ready && config?.revision && <WhatsAppTemplates key={config.revision}
            scope={scope} revision={config.revision} recipient={config.testRecipient} attempts={attempts} action={action} />}
          {tab === 'templates' && !ready && <span role="status">请先确认官方接入状态。</span>}
        </WorkspaceTabPanel>
      </div>
    </WorkspaceTabs>
  </Modal>;
}
