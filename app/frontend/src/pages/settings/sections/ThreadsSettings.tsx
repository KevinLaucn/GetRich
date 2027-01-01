import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { RefreshCw } from 'lucide-react';
import { DateTimeText } from '@/components/common/datetime';
import { notify } from '@/components/common/notifications';
import { WorkspaceInput } from '@/components/common/WorkspaceField';
import { WorkspaceSecretInput } from '@/components/common/WorkspaceSecretInput';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { navigateTo } from '@/lib/browser-navigation';
import { desktopPlatform, getActiveDesktopServer, isDesktopRuntime } from '@/lib/platform';
import { broadcastQueryInvalidation, getMemoryCacheScope, queryKeys, subscribeCacheScope } from '@/lib/query-client';
import type { ThreadsConfiguration } from '@/services/http-client';
import {
  checkThreadsAccount,
  fetchThreadsConfig,
  saveThreadsConfig,
  startThreadsOAuth,
} from '@/services/integrations/threads';
import { Modal } from '@/components/common/Modal';
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame';
import { DialogFooter } from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/skeleton';
import { IntegrationCard, type IntegrationCardApp } from '@/features/integrations/IntegrationCard';
import { IntegrationDialogIdentity, IntegrationScopeGrid, integrationDialogFooter } from '@/features/integrations/integration-dialog-chrome';
import { settingsSectionPath } from '../settings-sections';
import { useChannelControl } from './useChannelControls';

const outcomes = new Map([
  ['denied', '已取消 Threads 授权。'],
  ['threads_code_exchange_failed', 'Threads 授权码交换失败，请核对专用应用凭据和回调地址。'],
  ['threads_long_token_failed', 'Threads 长效令牌交换失败，请核对应用密钥后重新授权。'],
  ['threads_profile_failed', '未能核对 Threads 账号身份，请检查账号及基础权限。'],
  ['configuration_changed', '配置已变更，请核对后重新授权。'],
  ['state_expired', '授权已过期，请在同一浏览器重新发起。'],
  ['storage_unavailable', '无法保存 Threads 授权，请稍后重试。'],
]);

function useThreadsControl(managed: boolean) {
  return useChannelControl(managed, null, 'meta-threads', 'Threads', fetchThreadsConfig,
    (enabled, expectedRevision, config) => saveThreadsConfig({ appId: config.appId, enabled, expectedRevision }));
}

export function ThreadsSettings({ managed }: { managed: boolean }) {
  const scope = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope);
  const [open, setOpen] = useState(() => new URLSearchParams(window.location.search).get('threads') === '1');
  const control = useThreadsControl(managed);
  const { data, busy, error, loading } = control;
  const configured = Boolean(data?.appId && data.hasAppSecret);
  const enabled = configured && Boolean(data?.enabled);
  const account = data?.username ? '@' + data.username : '';
  const connectionStatus: IntegrationCardApp['connectionStatus'] = error ? 'error'
    : loading ? 'unverified' : !configured ? 'not_connected' : !enabled ? 'disabled'
    : data?.needsReauthorization ? 'auth_expired' : account ? 'healthy' : 'not_connected';
  const statusLabel = error ? '读取失败' : loading ? '正在读取' : !configured ? '未配置'
    : !enabled ? '已暂停' : data?.needsReauthorization ? '需要重新授权' : account ? '已授权' : '尚未授权';
  return (
    <>
      <IntegrationCard
        app={{ id: 'threads', name: 'Threads', purpose: '核对账号身份，自动续期授权。', connectionStatus }}
        statusLabel={managed ? statusLabel : '仅管理员可配置'}
        statusDetail={!managed ? 'Threads 官方接入' : error ? '请重新读取配置' : loading ? '正在核对授权' : account || (configured ? '在配置中连接账号' : '请先配置 Threads 应用')}
        connectionControls={
          <>
            <Button type="button" variant="outline" size="sm" disabled={!managed || busy} onClick={() => setOpen(true)}>配置</Button>
            <Switch aria-label="启用 Threads" checked={enabled} disabled={!configured || control.disabled}
              aria-busy={loading || busy} onCheckedChange={control.toggle} />
          </>
        }
      />
      {managed && open && <ThreadsFields key={scope} scope={scope} control={control} close={() => setOpen(false)} />}
    </>
  );
}

function ThreadsFields({ scope, control, close }: {
  scope: string;
  control: ReturnType<typeof useThreadsControl>;
  close: () => void;
}) {
  // Pin the revision at the first edit. A focus refresh must not silently rebase unsaved credentials.
  const [draft, setDraft] = useState<ThreadsConfiguration | null>(null);
  const [secret, setSecret] = useState('');
  const [disconnectRevision, setDisconnectRevision] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const pending = useRef<AbortController | null>(null);
  const config = draft ?? control.data;
  const confirmDisconnect = !!disconnectRevision && disconnectRevision === config?.revision;
  const appId = config?.appId ?? '';
  const enabled = config?.enabled ?? false;
  const dirty = !!draft && (appId.trim() !== control.data?.appId || !!secret.trim() ||
    enabled !== control.data?.enabled || draft.revision !== control.data?.revision);
  const locked = busy || confirmDisconnect || control.error;
  const ready = config?.hasAppSecret && enabled && !locked && !dirty && !conflict;
  const hasSavedSecret = config?.hasAppSecret && control.data?.appId === appId.trim();
  const canSave = dirty && /^\d{1,32}$/.test(appId.trim()) && (secret.trim() || hasSavedSecret);

  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.get('threads') === '1') {
      const outcome = url.searchParams.get('meta');
      if (outcome === 'connected') broadcastQueryInvalidation(queryKeys.integrations.provider(scope, 'meta-threads'));
      if (outcome && outcome !== 'connected') {
        setError(outcomes.get(outcome) ?? 'Threads 授权未完成，请核对配置后重试。');
      }
      url.searchParams.delete('threads');
      url.searchParams.delete('meta');
      navigateTo(url.pathname + url.search + url.hash, { replace: true });
    }
    return () => pending.current?.abort();
  }, []);

  async function run(action: 'save' | 'authorize' | 'check' | 'disconnect') {
    if (!config || conflict || pending.current || scope !== getMemoryCacheScope()) return;
    if (action === 'disconnect' && (!confirmDisconnect || dirty)) return;
    const controller = new AbortController();
    const { signal } = controller;
    pending.current = controller;
    const current = () => !signal.aborted && scope === getMemoryCacheScope();
    setBusy(true);
    setError('');
    setNotice('');
    try {
      if (action === 'authorize') {
        if (isDesktopRuntime()) {
          const server = getActiveDesktopServer();
          if (!server) throw new Error();
          await desktopPlatform.openExternalUrl(new URL(settingsSectionPath('chat') + '?threads=1', server).href);
          if (current()) setNotice('请在系统浏览器登录并连接 Threads，完成后刷新授权状态。');
          return;
        }
        const { authorizeUrl } = await startThreadsOAuth(signal);
        const url = new URL(authorizeUrl);
        if (url.origin !== 'https://threads.com' || url.pathname !== '/oauth/authorize' ||
          url.searchParams.get('client_id') !== config.appId ||
          url.searchParams.get('redirect_uri') !== config.callbackUrl) throw new Error();
        if (current()) window.location.assign(url.href);
        return;
      }
      let data: ThreadsConfiguration;
      if (action === 'check') {
        if (!config.revision) return;
        data = await checkThreadsAccount(config.revision, signal);
      } else {
        data = await saveThreadsConfig({
          appId: appId.trim(),
          appSecret: secret.trim() || null,
          expectedRevision: config.revision ?? null,
          enabled,
          disconnect: action === 'disconnect',
        }, signal);
      }
      if (!current()) return;
      await control.refresh(data);
      if (!current()) return;
      setDraft(null);
      setSecret('');
      setDisconnectRevision(null);
      if (action === 'disconnect') {
        notify.success({ title: '已断开当前工作区的 Threads 授权', description: '如需撤销应用权限，请前往 Threads。' });
      } else if (action === 'save') notify.success({ title: 'Threads 配置已保存' });
      else if (!data.needsReauthorization) notify.success({ title: '已核对 Threads 账号' });
    } catch (reason) {
      if (!current()) return;
      if (reason && typeof reason === 'object' && 'code' in reason && reason.code === 'integration_changed') {
        setSecret('');
        setDraft(null);
        setDisconnectRevision(null);
        setConflict(true);
        setError('配置已变更，请关闭后重新打开，核对最新配置。');
        await control.refresh();
      } else {
        setError(action === 'check' ? '暂时无法核对 Threads 账号，请稍后重试。' : '操作失败，请核对 Threads 应用配置或稍后重试。');
      }
    } finally {
      if (current()) {
        pending.current = null;
        setBusy(false);
      }
    }
  }

  const status = config?.needsReauthorization ? '授权已失效，请重新授权。'
    : config?.username ? <>@{config.username}{config.expiresAtMs ? <> · 有效期至 <DateTimeText value={config.expiresAtMs} mode="date" /></> : null}</>
    : '尚未授权';
  const fieldSkeleton = <Skeleton className="h-8 w-full" />;
  return (
    <Modal title={<IntegrationDialogIdentity id="threads" name="Threads" />} close={close}
      bodyLayout="flush" width="wide" dismissDisabled={busy}
      footer={
        <DialogFooter className={integrationDialogFooter}>
          <span className="text-xs text-muted-foreground" role="status">
            {busy ? '正在处理…' : dirty ? '有未保存的修改' : !conflict && config?.hasAppSecret ? '配置已保存' : ''}
          </span>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={close}>关闭</Button>
            {!conflict && <>
              <Button type="button" size="sm" variant="outline" disabled={locked || !canSave}
                onClick={() => void run('save')}>保存配置</Button>
              <Button type="button" size="sm" disabled={!ready} onClick={() => void run('authorize')}>
                {config?.username || config?.needsReauthorization ? '重新授权' : '连接 Threads'}
              </Button>
            </>}
          </div>
        </DialogFooter>
      }>
      <div className="integration-form">
        {error && <span role="alert" className="text-sm text-destructive">{error}</span>}
        {!dirty && notice && <span role="status" className="text-sm">{notice}</span>}
        {control.error && <Button size="sm" variant="outline" disabled={busy} onClick={() => void control.refresh()}>重新读取配置</Button>}
          <Frame spacing="sm" className="min-w-0" aria-busy={control.loading}>
            <FrameHeader className="flex-row items-center justify-between gap-2">
              <FrameTitle>连接配置</FrameTitle>
              {config && !conflict ? <Switch checked={enabled} onCheckedChange={(next: boolean) => setDraft({ ...config, enabled: next })}
                disabled={locked} aria-label="启用 Threads 官方接入" />
                : control.loading && <Skeleton className="h-4 w-8 shrink-0 rounded-full" />}
            </FrameHeader>
            {!conflict && (config || control.loading) && <FramePanel className="grid min-w-0 gap-3">
              <div className="integration-form-row">
                <label htmlFor="threadsAppId">Threads App ID</label>
                {config ? <WorkspaceInput id="threadsAppId" appearance="surface" className="h-8 px-2.5"
                  inputMode="numeric" autoComplete="off" value={appId} disabled={locked}
                  onChange={(event) => setDraft({ ...config, appId: event.currentTarget.value })} /> : fieldSkeleton}
              </div>
              <div className="integration-form-row">
                <label htmlFor="threadsSecret">Threads App Secret</label>
                {config ? <WorkspaceSecretInput id="threadsSecret" label="Threads App Secret" value={secret}
                  appearance="surface" placeholder={hasSavedSecret ? '已保存，留空保留' : '输入应用密钥'}
                  onChange={(value) => { setDraft(config); setSecret(value); }} disabled={locked} /> : fieldSkeleton}
              </div>
              <small className="text-muted-foreground">请使用 Threads 专用密钥。更换应用或密钥后需要重新授权。</small>
              <div className="integration-form-row">
                <label htmlFor="threadsCallback">OAuth 回调地址</label>
                {config ? <WorkspaceInput id="threadsCallback" readOnly value={config.callbackUrl} title={config.callbackUrl}
                  appearance="surface" className="h-8 px-2.5" onFocus={(event) => event.currentTarget.select()} /> : fieldSkeleton}
              </div>
            </FramePanel>}
          </Frame>
          {!conflict && (config || control.loading) && <Frame spacing="sm" className="min-w-0" aria-busy={control.loading}>
            <FrameHeader className="flex-row items-center justify-between gap-2">
              <FrameTitle>账号授权</FrameTitle>
              <Button type="button" size="icon-sm" variant="ghost" aria-label="刷新 Threads 授权状态"
                disabled={!config || locked || dirty} onClick={() => void control.refresh()}>
                <RefreshCw aria-hidden="true" />
              </Button>
            </FrameHeader>
            <FramePanel className="grid min-w-0 gap-3">
              {config ? <span className="wrap-anywhere text-sm">{status}</span> : <Skeleton className="h-5 w-full" />}
              <IntegrationScopeGrid scopes={['threads_basic']} labels={{ threads_basic: '基础资料' }} />
              <small className="text-muted-foreground">仅核对账号，不收发私信或发布内容。暂停后保留授权并停止自动续期。</small>
              {config && (config.username || config.needsReauthorization) && (
                <div className="flex flex-wrap items-center gap-2">
                  {!config.needsReauthorization && <Button type="button" size="sm" variant="outline" disabled={!ready || !config.revision}
                    onClick={() => void run('check')}>检查授权</Button>}
                  {confirmDisconnect && <>
                    <span className="text-sm">断开将清除当前工作区的授权并停用，保留应用配置。</span>
                    <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setDisconnectRevision(null)}>取消</Button>
                  </>}
                  <Button type="button" size="sm" variant="outline" disabled={busy || dirty || control.error || !config.revision}
                    onClick={() => confirmDisconnect ? void run('disconnect') : setDisconnectRevision(config.revision ?? null)}>
                    {confirmDisconnect ? '确认断开' : '断开 Threads'}
                  </Button>
                </div>
              )}
            </FramePanel>
          </Frame>}
      </div>
    </Modal>
  );
}
