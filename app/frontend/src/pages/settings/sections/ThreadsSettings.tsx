import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { notify } from '@/components/common/notifications';
import { WorkspaceInput } from '@/components/common/WorkspaceField';
import { WorkspaceSecretInput } from '@/components/common/WorkspaceSecretInput';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { navigateTo } from '@/lib/browser-navigation';
import { desktopPlatform, getActiveDesktopServer, isDesktopRuntime } from '@/lib/platform';
import { getMemoryCacheScope, subscribeCacheScope } from '@/lib/query-client';
import type { ThreadsConfiguration } from '@/services/http-client';
import {
  checkThreadsAccount,
  fetchThreadsConfig,
  saveThreadsConfig,
  startThreadsOAuth,
} from '@/services/integrations/threads';
import { SettingsGroup, SettingsRow } from '../components/SettingsGroup';
import { settingsSectionPath } from '../settings-sections';

export function ThreadsSettings() {
  const scope = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope);
  const [open, setOpen] = useState(() => new URLSearchParams(window.location.search).get('threads') === '1');

  return (
    <SettingsGroup id="threads-settings" title="社交账号">
      <SettingsRow title="Threads" description="授权后核对账号和用户名，不收发私信或发布内容。">
        <Button type="button" variant="outline" size="sm" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? '收起' : '配置 Threads'}
        </Button>
      </SettingsRow>
      {open && <ThreadsFields key={scope} scope={scope} />}
    </SettingsGroup>
  );
}

function ThreadsFields({ scope }: { scope: string }) {
  const [config, setConfig] = useState<ThreadsConfiguration | null>(null);
  const [appId, setAppId] = useState('');
  const [secret, setSecret] = useState('');
  const [enabled, setEnabled] = useState(false);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const pending = useRef<AbortController | null>(null);
  const dirty = !!config && (appId.trim() !== config.appId || !!secret.trim() || enabled !== config.enabled);
  const ready = config?.hasAppSecret && config.enabled && !busy && !dirty;
  const hasSavedSecret = config?.hasAppSecret && config.appId === appId.trim();
  const canSave = dirty && /^\d{1,32}$/.test(appId.trim()) && (secret.trim() || hasSavedSecret);

  function receive(data: ThreadsConfiguration) {
    setConfig(data);
    setAppId(data.appId);
    setSecret('');
    setEnabled(data.enabled);
    setConfirmDisconnect(false);
  }

  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.get('threads') === '1') {
      const outcome = url.searchParams.get('meta');
      if (outcome && outcome !== 'connected') {
        setError(outcome === 'denied' ? '已取消 Threads 授权。' : 'Threads 授权未完成，请核对配置后重试。');
      }
      url.searchParams.delete('threads');
      url.searchParams.delete('meta');
      navigateTo(url.pathname + url.search + url.hash, { replace: true });
    }
    const controller = new AbortController();
    pending.current = controller;
    void fetchThreadsConfig(controller.signal).then((data) => {
      if (!controller.signal.aborted) receive(data);
    }).catch(() => {
      if (!controller.signal.aborted) setError('读取配置失败，请收起后重新打开。');
    }).finally(() => {
      if (!controller.signal.aborted) {
        pending.current = null;
        setLoading(false);
      }
    });
    return () => pending.current?.abort();
  }, []);

  async function run(action: 'save' | 'authorize' | 'check' | 'disconnect') {
    if (!config || pending.current || scope !== getMemoryCacheScope()) return;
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
          if (current()) setNotice('请在系统浏览器登录并连接 Threads，完成后重新打开此配置。');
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
      receive(data);
      if (action === 'disconnect') {
        notify.success({ title: '已清除 Threads 本地授权', description: '如需撤销应用权限，请前往 Threads。' });
      } else if (action === 'save') notify.success({ title: 'Threads 配置已保存' });
      else if (!data.needsReauthorization) notify.success({ title: '已核对 Threads 账号' });
    } catch (reason) {
      if (!current()) return;
      if (reason && typeof reason === 'object' && 'code' in reason && reason.code === 'integration_changed') {
        setSecret('');
        setConfig(null);
        setError('配置已变更，请收起后重新打开，核对最新配置。');
      } else {
        setError('操作失败，请核对 Threads 应用配置或稍后重试。');
      }
    } finally {
      if (current()) {
        pending.current = null;
        setBusy(false);
      }
    }
  }

  const account = config?.username ? '@' + config.username : '尚未授权';
  const status = config?.needsReauthorization ? '授权已失效，请重新授权。'
    : config?.expiresAtMs ? account + ' · 有效期至 ' + new Date(config.expiresAtMs).toLocaleDateString() : account;
  const locked = busy || confirmDisconnect;
  return (
    <>
      {(loading || config) && (
        <>
          <SettingsRow title="启用 Threads" description="停用后保留本地授权并暂停自动续期。" loading={loading}>
            <Switch checked={enabled} onCheckedChange={setEnabled} disabled={locked} aria-label="启用 Threads" className="ms-auto flex" />
          </SettingsRow>
          <SettingsRow title="Threads App ID" labelFor="threadsAppId" loading={loading}>
            <div className="integration-field w-64 max-w-full">
              <WorkspaceInput id="threadsAppId" appearance="surface" className="h-8 px-2.5"
                inputMode="numeric" autoComplete="off" value={appId}
                onChange={(event) => setAppId(event.currentTarget.value)} disabled={locked} />
            </div>
          </SettingsRow>
          <SettingsRow title="Threads App Secret" labelFor="threadsSecret" loading={loading}
            description="请使用 Threads 专用密钥。更换应用或密钥后需要重新授权。">
            <div className="integration-field w-64 max-w-full">
              <WorkspaceSecretInput id="threadsSecret" label="Threads App Secret" value={secret}
                appearance="surface" placeholder={hasSavedSecret ? '已保存，留空保留' : '输入应用密钥'}
                onChange={setSecret} disabled={locked} />
            </div>
          </SettingsRow>
          <SettingsRow title="OAuth 回调地址" labelFor="threadsCallback" loading={loading}
            description="复制到 Threads 应用的有效重定向 URI。">
            <div className="integration-field w-64 max-w-full">
              <WorkspaceInput id="threadsCallback" readOnly value={config?.callbackUrl ?? ''}
                title={config?.callbackUrl} appearance="surface" className="h-8 px-2.5"
                onFocus={(event) => event.currentTarget.select()} />
            </div>
          </SettingsRow>
          <SettingsRow title="账号授权" description={dirty ? '请先保存配置。' : status} loading={loading}>
            <div className="flex min-w-0 flex-wrap items-center gap-2 @sm:justify-end">
              <Button type="button" size="sm" variant="outline" disabled={locked || !canSave}
                onClick={() => void run('save')}>保存配置</Button>
              {config?.username && !config.needsReauthorization && (
                <Button type="button" size="sm" variant="outline" disabled={!ready || !config.revision || confirmDisconnect}
                  onClick={() => void run('check')}>检查授权</Button>
              )}
              <Button type="button" size="sm" disabled={!ready || confirmDisconnect} onClick={() => void run('authorize')}>
                {config?.username || config?.needsReauthorization ? '重新授权' : '连接 Threads'}
              </Button>
            </div>
          </SettingsRow>
          {(config?.username || config?.needsReauthorization) && (
            <SettingsRow title="断开连接" description="仅清除本地授权并停用，保留应用配置。">
              <div className="flex min-w-0 flex-wrap items-center gap-2 @sm:justify-end">
                {confirmDisconnect && (
                  <Button type="button" size="sm" variant="ghost" disabled={busy}
                    onClick={() => setConfirmDisconnect(false)}>取消</Button>
                )}
                <Button type="button" size="sm" variant="outline" disabled={busy || dirty}
                  onClick={() => confirmDisconnect ? void run('disconnect') : setConfirmDisconnect(true)}>
                  {confirmDisconnect ? '确认断开' : '断开 Threads'}
                </Button>
              </div>
            </SettingsRow>
          )}
        </>
      )}
      {error && <SettingsRow title={<span role="alert" className="text-destructive">{error}</span>} />}
      {!dirty && notice && <SettingsRow title={<span role="status">{notice}</span>} />}
    </>
  );
}
