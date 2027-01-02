import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Check, CircleCheck, Copy, ExternalLink, RefreshCw } from 'lucide-react';
import { DateTimeText } from '@/components/common/datetime';
import { notify } from '@/components/common/notifications';
import { Alert, AlertDescription } from '@/components/reui/alert';
import { Badge } from '@/components/reui/badge';
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame';
import { Button } from '@/components/ui/button';
import { DialogFooter } from '@/components/ui/dialog';
import { WorkspaceInput } from '@/components/common/WorkspaceField';
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import {
  IntegrationPermissions,
  IntegrationScopeGrid,
  integrationDialogFooter,
  integrationInputGroup,
} from '@/features/integrations/integration-dialog-chrome';
import { WorkspaceSecretInput } from '@/components/common/WorkspaceSecretInput';
import { Switch } from '@/components/ui/switch';
import type { MetaIntegrationConfigurationResponse } from '@/services/http-client';
import {
  configureFacebookWebhook,
  readFacebookWebhook,
  saveMetaFacebookConfig,
  saveMetaInstagramConfig,
  startMetaFacebookOAuth,
  startMetaInstagramOAuth,
} from '@/services/integrations/meta';
import { desktopPlatform, getActiveDesktopServer, isDesktopRuntime } from '@/lib/platform';
import { getMemoryCacheScope, subscribeCacheScope } from '@/lib/query-client';

export type MetaChannelKind = 'facebook' | 'instagram';

export interface MetaChannelDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  channel: MetaChannelKind;
  readConfig: () => Promise<MetaIntegrationConfigurationResponse>;
  currentConfig?: MetaIntegrationConfigurationResponse;
  pendingInstagram?: boolean;
  onSaved?: (config: MetaIntegrationConfigurationResponse) => Promise<void>;
}

export function useMetaChannelConfiguration({
  open,
  onOpenChange,
  channel,
  readConfig,
  currentConfig,
  pendingInstagram,
  onSaved,
}: MetaChannelDialogProps) {
  const [config, setConfig] = useState<MetaIntegrationConfigurationResponse | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [appId, setAppId] = useState('');
  const [appSecret, setAppSecret] = useState('');
  const [configId, setConfigId] = useState('');
  const [reuseSecret, setReuseSecret] = useState(false);
  const [confirmNever, setConfirmNever] = useState(false);
  const [confirmAction, setConfirmAction] = useState<'webhook' | 'disconnect' | null>(null);
  const [checking, setChecking] = useState(false);
  const [verifyToken, setVerifyToken] = useState('');
  const [loading, setLoading] = useState(open);
  const [saving, setSaving] = useState(false);
  const [authorizing, setAuthorizing] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [callbackCopied, setCallbackCopied] = useState(false);

  const scope = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope);
  const epoch = useRef(0);
  const readController = useRef<AbortController | null>(null);
  const writeEpoch = useRef<number | null>(null);
  const isFacebook = channel === 'facebook';
  const title = isFacebook
    ? 'Facebook Messenger 官方 API'
    : 'Instagram 官方 API（Unified Login）';
  const requiredScopes = isFacebook
    ? ['pages_messaging', 'pages_manage_metadata', 'pages_read_engagement', 'pages_show_list']
    : ['instagram_basic', 'instagram_manage_messages'];
  const busy = saving || authorizing || checking;
  const dirty = Boolean(config && (enabled !== config.enabled || appId.trim() !== (config.appId ?? '')
    || configId.trim() !== (config.configId ?? '') || reuseSecret || confirmNever !== config.confirmNonExpiring
    || appSecret.trim() || verifyToken.trim()));
  const validIds = /^\d{1,64}$/.test(appId.trim()) &&
    ((isFacebook && !configId.trim()) || /^\d{1,64}$/.test(configId.trim()));
  const sameApp = appId.trim() === config?.appId;
  const canSave = validIds && (appSecret.trim() || reuseSecret || (sameApp && config?.hasAppSecret));
  const canAuthorize = Boolean(config?.configured && config.enabled && !dirty && !loading && !busy);

  function receive(data: MetaIntegrationConfigurationResponse) {
    setConfig(data);
    setEnabled(data.enabled);
    setAppId(data.appId ?? '');
    setConfigId(data.configId ?? '');
    setConfirmNever(data.confirmNonExpiring);
    setReuseSecret(false);
    setConfirmAction(null);
    setAppSecret('');
    setVerifyToken('');
  }

  const loadConfig = useCallback(async (conflictMessage?: string) => {
    readController.current?.abort();
    const controller = new AbortController();
    readController.current = controller;
    const version = epoch.current;
    const current = () => !controller.signal.aborted && epoch.current === version && scope === getMemoryCacheScope();
    setLoading(true);
    setConfirmAction(null);
    setError('');
    setAppSecret('');
    setVerifyToken('');
    try {
      const data = await readConfig();
      if (!current()) return;
      receive(data);
      if (conflictMessage) setError(conflictMessage);
    } catch {
      if (!current()) return;
      setConfig(null);
      setError(conflictMessage ? conflictMessage + ' 暂无法读取最新配置，请重试。' : '暂时无法读取 Meta 官方接入配置，请稍后重试。');
    } finally {
      if (current()) {
        readController.current = null;
        setLoading(false);
      }
    }
  }, [readConfig, scope]);

  useEffect(() => {
    if (open) {
      epoch.current += 1;
      setConfig(null);
      setAppId('');
      setAppSecret('');
      setVerifyToken('');
      setNotice('');
      setCallbackCopied(false);
      setError('');
      setLoading(true);
      setSaving(false);
      setAuthorizing(false);
      setChecking(false);
      setConfirmAction(null);
      void loadConfig();
    }
    return () => { epoch.current += 1; readController.current?.abort(); };
  }, [open, loadConfig]);

  // OAuth can finish in another window. Keep an untouched dialog in sync with
  // its card, but never move an edited secret or confirmation to a new revision.
  useEffect(() => {
    if (!open || loading || busy || dirty || !config || !currentConfig || scope !== getMemoryCacheScope()) return;
    if (currentConfig.revision === config.revision && currentConfig.enabled === config.enabled &&
        currentConfig.hasAccessToken === config.hasAccessToken && currentConfig.connectedAccounts === config.connectedAccounts) return;
    receive(currentConfig);
    setNotice('');
    setError('');
  }, [open, loading, busy, dirty, config, currentConfig, scope]);

  async function handleSave(disconnect = false) {
    const version = epoch.current;
    if (!config || loading || readController.current || busy || writeEpoch.current === version) return;
    if (disconnect && (dirty || confirmAction !== 'disconnect')) return;
    writeEpoch.current = version;
    const current = () => epoch.current === version && scope === getMemoryCacheScope();
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const payload = {
        enabled: disconnect ? false : enabled,
        disconnect,
        appId: appId.trim() || null,
        configId: configId.trim(),
        ...(!isFacebook && { reuseFacebookSecret: reuseSecret, confirmNonExpiring: confirmNever }),
        appSecret: appSecret.trim() || null,
        verifyToken: verifyToken.trim() || null,
        expectedRevision: config?.revision ?? null,
      };
      const updated = isFacebook
        ? await saveMetaFacebookConfig(payload)
        : await saveMetaInstagramConfig(payload);
      if (scope === getMemoryCacheScope()) await onSaved?.(updated);
      if (!current()) return;
      receive(updated);
      if (disconnect) notify.success({
        title: `已断开当前工作区的 ${isFacebook ? 'Facebook' : 'Instagram'} 授权`,
        description: '平台授权请在 Meta 管理。',
      });
    } catch (reason) {
      if (!current()) return;
      const code = reason && typeof reason === 'object' && 'code' in reason ? String(reason.code) : '';
      if (['integration_changed', 'configuration_changed', 'save_conflict'].includes(code)) {
        await loadConfig('配置已在其他窗口更新，请核对最新配置后重新保存。');
      } else {
        setError(code === 'meta_app_mismatch' ? '请核对 Facebook 已保存的 App ID 和密钥。' : '保存 Meta 配置失败，请检查表单或刷新后重试。');
      }
    } finally {
      if (writeEpoch.current === version) writeEpoch.current = null;
      if (current()) setSaving(false);
    }
  }

  async function handleWebhook(write: boolean) {
    const version = epoch.current;
    if (!isFacebook || !config?.revision || dirty || busy || writeEpoch.current === version) return;
    if (write && (confirmAction !== 'webhook' || !canAuthorize)) return;
    const current = () => epoch.current === version && scope === getMemoryCacheScope();
    writeEpoch.current = version;
    setChecking(true);
    setNotice('');
    setError('');
    setConfirmAction(null);
    try {
      const result = write ? await configureFacebookWebhook(config.revision) : await readFacebookWebhook();
      if (!current()) return;
      if (result.active) setNotice('Page 回调地址与所需字段匹配，账号收信仍需单独验证。');
      else setError('当前应用的 Page 回调未启用或订阅字段不完整。');
    } catch (reason) {
      if (!current()) return;
      const code = reason && typeof reason === 'object' && 'code' in reason ? String(reason.code) : '';
      if (code === 'integration_changed') await loadConfig('配置已更新，请核对后重试。');
      else setError(code === 'meta_page_callback_conflict' ? '当前应用已绑定其他 Page 回调地址，已停止操作。'
        : code === 'meta_https_required' ? '请先配置公开的 HTTPS 站点地址。'
        : '无法核验 Page 订阅，请检查应用凭据及回调地址。');
    } finally {
      if (writeEpoch.current === version) writeEpoch.current = null;
      if (current()) setChecking(false);
    }
  }

  async function handleAuthorize() {
    const version = epoch.current;
    if (!canAuthorize || writeEpoch.current === version) return;
    writeEpoch.current = version;
    const current = () => epoch.current === version && scope === getMemoryCacheScope();
    setAuthorizing(true);
    setError('');
    try {
      if (isDesktopRuntime()) {
        // The desktop's private HTTP cookie jar is not available to the
        // browser. Start and finish the OAuth intent in the same browser.
        const server = getActiveDesktopServer();
        if (!server) throw new Error('未连接到搞钱办服务器。');
        await desktopPlatform.openExternalUrl(new URL('/app/settings/chat', server).href);
        if (current()) setNotice('请在系统浏览器登录后，从聊天渠道设置发起并完成 Meta 授权。');
        return;
      }
      const res = isFacebook ? await startMetaFacebookOAuth() : await startMetaInstagramOAuth();
      if (!current()) return;
      const url = new URL(res.authorizeUrl);
      if (url.origin !== 'https://www.facebook.com' || !/^\/(?:v\d+\.\d+\/)?dialog\/oauth$/.test(url.pathname)
        || url.searchParams.get('client_id') !== config?.appId
        || url.searchParams.get('config_id') !== (config.configId ?? null)
        || url.searchParams.get('redirect_uri') !== config.oauthCallbackUrl) throw new Error('授权地址无效。');
      window.location.assign(url.href);
    } catch {
      if (current()) setError('请先保存有效的 App ID 与 App Secret，再发起官方 OAuth 授权。');
    } finally {
      if (writeEpoch.current === version) writeEpoch.current = null;
      if (current()) setAuthorizing(false);
    }
  }

  async function copyWebhook() {
    if (!config?.webhookUrl) return;
    const version = epoch.current;
    const current = () => epoch.current === version && scope === getMemoryCacheScope();
    try {
      await navigator.clipboard.writeText(config.webhookUrl);
      if (!current()) return;
      setCallbackCopied(true);
      window.setTimeout(() => { if (current()) setCallbackCopied(false); }, 2000);
    } catch {
      if (current()) setError('无法写入剪贴板，请手动复制。');
    }
  }

  const connectedLabel = config?.hasAccessToken
    ? !config.enabled ? '已暂停，保留授权'
      : pendingInstagram && config.revision === currentConfig?.revision
      ? config.connectedAccounts > 0
        ? `已验证 ${config.connectedAccounts} 个账号，另有账号实时接收待验证`
        : '已授权，可读取 · 实时接收待验证'
      : config.connectedAccounts > 0
      ? `已验证 ${config.connectedAccounts} 个官方账号`
      : '已保存授权，待验证或重新授权'
    : config?.grants.length ? '已保存的授权不可用，请重新授权' : '未保存账号授权';

  const footer = (
    <DialogFooter className={integrationDialogFooter}>
      <span role="status" className="flex items-center gap-1 text-xs text-muted-foreground">
        {loading ? <><Spinner className="size-3.5" /> 读取配置</>
          : !config ? '配置读取失败'
          : dirty ? '有未保存的修改'
          : config.configured ? <><CircleCheck className="size-3.5 text-success-foreground" /> 配置已保存</>
          : '请先保存配置'}
      </span>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => onOpenChange(false)}>关闭</Button>
        {!config && !loading && (
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void loadConfig()}>重新读取配置</Button>
        )}
        <Button type="button" variant="outline" size="sm" disabled={!config || !dirty || !canSave || loading || busy} onClick={() => void handleSave()}>
          {saving && <Spinner className="size-3.5" />} 保存配置
        </Button>
        <Button type="button" size="sm" disabled={!canAuthorize} onClick={() => void handleAuthorize()}>
          {config?.hasAccessToken ? '重新授权' : '连接官方账号'}
          {authorizing ? <Spinner className="size-3.5" /> : <ExternalLink className="size-3.5" />}
        </Button>
      </div>
    </DialogFooter>
  );

  const fieldSkeleton = <Skeleton className="h-8 w-full" />;
  const switchSkeleton = <Skeleton className="h-4 w-8 shrink-0 rounded-full" />;
  const content = (
    <div className="integration-form">
      <Frame spacing="sm" className="min-w-0">
        <FrameHeader>
          <FrameTitle>连接配置</FrameTitle>
        </FrameHeader>
        <FramePanel className="grid min-w-0 gap-3">
          {loading || config ? (
            <>
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="text-sm font-medium">启用官方接入</span>
                <div className="ms-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
                  {config ? (
                    <Badge
                      variant={config.hasAccessToken && config.enabled && config.connectedAccounts > 0 ? 'success-light' : 'outline'}
                      className="h-auto min-h-5 max-w-full whitespace-normal"
                    >
                      {connectedLabel}
                    </Badge>
                  ) : <Skeleton className="h-5 w-24" />}
                  <Button type="button" size="icon-sm" variant="ghost" aria-label="刷新官方接入状态"
                    disabled={loading || busy || dirty} onClick={() => void loadConfig()}>
                    {loading ? <Spinner aria-hidden="true" /> : <RefreshCw aria-hidden="true" />}
                  </Button>
                  {config ? (
                    <Switch checked={enabled} disabled={loading || busy} onCheckedChange={setEnabled}
                      aria-label={`启用 ${title}`} />
                  ) : switchSkeleton}
                </div>
              </div>
              <div className="integration-form-row">
                <label htmlFor="metaAppId">App ID</label>
                {config ? (
                  <WorkspaceInput id="metaAppId" value={appId} inputMode="numeric" autoComplete="off"
                    appearance="surface" className="h-8 px-2.5"
                    onChange={(e) => { setAppId(e.target.value); setConfirmNever(false); setReuseSecret(false); }}
                    placeholder="输入 Meta App ID" disabled={loading || busy} />
                ) : fieldSkeleton}
              </div>
              <div className="integration-form-row">
                <label htmlFor="metaConfigId" title={isFacebook ? 'Facebook Login for Business 配置 ID' : 'Unified Login 配置 ID'}>
                  配置 ID<span className="text-xs text-muted-foreground">{isFacebook ? '（可选）' : '（必填）'}</span>
                </label>
                {config ? (
                  <WorkspaceInput id="metaConfigId" inputMode="numeric" autoComplete="off" value={configId}
                    appearance="surface" className="h-8 px-2.5"
                    onChange={(e) => { setConfigId(e.target.value); setConfirmNever(false); }}
                    placeholder={isFacebook ? '仅支持用户令牌配置，勿填 Instagram 配置 ID' : '输入 Instagram config_id'}
                    disabled={loading || busy} />
                ) : fieldSkeleton}
              </div>
              {!isFacebook && (
                <label className="flex min-w-0 items-center justify-between gap-3 text-sm">
                  <span>本次保存时使用 Facebook 已保存的同一应用密钥</span>
                  {config ? (
                    <Switch checked={reuseSecret} disabled={loading || busy || !appId.trim()}
                      onCheckedChange={(checked: boolean) => { setReuseSecret(checked); setAppSecret(''); }} />
                  ) : switchSkeleton}
                </label>
              )}
              <div className="integration-form-row">
                <label htmlFor="metaAppSecret">App Secret</label>
                {config ? (
                  <WorkspaceSecretInput
                    id="metaAppSecret" label="App Secret" value={appSecret} onChange={setAppSecret}
                    appearance="surface"
                    placeholder={reuseSecret ? '服务器核对 App ID 后复制一次' : sameApp && config.hasAppSecret ? '已保存，输入新密钥可替换' : '输入 Meta App Secret'}
                    disabled={loading || busy || reuseSecret}
                  />
                ) : fieldSkeleton}
              </div>
              <div className="integration-form-row">
                <label htmlFor="metaVerifyToken">Webhook Verify Token</label>
                {config ? (
                  <WorkspaceSecretInput
                    id="metaVerifyToken" label="Webhook Verify Token" value={verifyToken} onChange={setVerifyToken}
                    appearance="surface"
                    placeholder={config.hasVerifyToken ? '已保存，输入新令牌可替换' : '尚未保存，请与开发者后台使用相同的验证令牌'}
                    disabled={loading || busy}
                  />
                ) : fieldSkeleton}
                <small className="text-muted-foreground">密钥和验证令牌由服务端加密保存，留空保留原值。</small>
              </div>
              {!isFacebook && (
                <label className="flex min-w-0 items-center justify-between gap-3 text-sm">
                  <span>已在此配置中确认系统用户令牌设为「永不」过期</span>
                  {config ? (
                    <Switch checked={confirmNever} disabled={loading || busy || !configId.trim()} onCheckedChange={setConfirmNever} />
                  ) : switchSkeleton}
                </label>
              )}
              {(config?.hasAccessToken || !!config?.grants.length) && (
                <small className="text-muted-foreground">更换应用、密钥、配置 ID 或令牌期限设置会清除本渠道所有账号授权。</small>
              )}
            </>
          ) : (
            <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>
          )}
        </FramePanel>
      </Frame>
      {(loading || config) && (
        <Frame spacing="sm" className="min-w-0">
          <FrameHeader className="flex-row flex-wrap items-center justify-between gap-2">
            <FrameTitle>授权与回调</FrameTitle>
            <Badge variant="outline">聊天所需 {requiredScopes.length} 项</Badge>
          </FrameHeader>
          <FramePanel className="grid min-w-0 gap-3">
            {config?.grants.map((grant, index) => (
              <div key={index} className="grid min-w-0 gap-1 text-sm">
                <span>授权组 {index + 1} · {grant.accounts} 个账号 · {grant.expiresAtMs
                  ? (grant.expiresAtMs <= Date.now() ? '已过期' : <><DateTimeText value={grant.expiresAtMs} mode="detail" /> 到期</>)
                  : grant.nonExpiring ? '无固定期限，可被撤销' : '期限待核实'}</span>
                <small className="text-muted-foreground">已授予 {grant.grantedScopes.length} 项权限</small>
              </div>
            ))}
            <div className="integration-form-row">
              <label htmlFor="metaOAuthUrl">OAuth 回调地址</label>
              <div className="grid min-w-0 gap-1">
                {config ? (
                  <WorkspaceInput id="metaOAuthUrl" readOnly value={config.oauthCallbackUrl} title={config.oauthCallbackUrl}
                    aria-describedby={!isFacebook ? 'metaInstagramRedirectHint' : undefined}
                    appearance="surface" className="h-8 px-2.5" onFocus={(event) => event.currentTarget.select()} />
                ) : fieldSkeleton}
                {!isFacebook && (
                  <small id="metaInstagramRedirectHint" className="text-muted-foreground">
                    请在 Unified Login 配置中选择上方 Instagram 回调地址，避免误选 Facebook 回调。
                  </small>
                )}
              </div>
            </div>
            {(!config || config.webhookUrl) && (
              <div className="integration-form-row">
                <label htmlFor="metaWebhookUrl">Webhook 回调地址</label>
                {config?.webhookUrl ? (
                  <InputGroup className={integrationInputGroup}>
                    <InputGroupInput id="metaWebhookUrl" readOnly value={config.webhookUrl} title={config.webhookUrl}
                      className="min-w-0 text-(length:--font-size-ui)" />
                    <InputGroupAddon align="inline-end">
                      <InputGroupButton type="button" size="icon-xs" aria-label="复制 Webhook 回调地址"
                        title={callbackCopied ? '已复制' : '复制 Webhook 回调地址'} onClick={copyWebhook}>
                        {callbackCopied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
                      </InputGroupButton>
                    </InputGroupAddon>
                  </InputGroup>
                ) : fieldSkeleton}
              </div>
            )}
            {isFacebook ? (
              <div className="flex flex-wrap gap-2">
                <Button type="button" variant="outline" size="sm" disabled={loading || busy || dirty || !config?.hasAppSecret}
                  onClick={() => void handleWebhook(false)}>检查 Page 订阅</Button>
                <Button type="button" variant="outline" size="sm" disabled={!canAuthorize}
                  onClick={() => setConfirmAction('webhook')}>配置 Page 订阅</Button>
              </div>
            ) : (
              <small className="text-muted-foreground">请在 Meta 开发者后台配置 Instagram Webhook，订阅 messages 和 messaging_seen。</small>
            )}
            {(config?.hasAccessToken || !!config?.grants.length) && (
              <Button type="button" variant="outline" size="sm" className="justify-self-start" disabled={dirty || loading || busy}
                onClick={() => setConfirmAction('disconnect')}>断开账号授权</Button>
            )}
            {confirmAction && !dirty && !loading && (
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <span>{confirmAction === 'webhook'
                  ? '将向 Meta 提交当前应用的 Page 回调和消息、回显、送达、已读订阅。'
                  : '将清除当前工作区本渠道所有账号令牌并停用连接，平台上的授权仍保留。'}</span>
                <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => setConfirmAction(null)}>取消</Button>
                <Button type="button" size="sm" disabled={busy}
                  onClick={() => confirmAction === 'webhook' ? void handleWebhook(true) : void handleSave(true)}>
                  {confirmAction === 'webhook' ? '确认配置' : '确认断开'}
                </Button>
              </div>
            )}
            <IntegrationPermissions scopes={requiredScopes}>
              {config?.grants.map(({ grantedScopes }, index) => {
                const matches = grantedScopes.length === requiredScopes.length &&
                  requiredScopes.every(scope => grantedScopes.includes(scope));
                if (!grantedScopes.length || matches) return null;
                return (
                  <div className="grid min-w-0 gap-1.5" key={index}>
                    <small>授权组 {index + 1} 已授予</small>
                    <IntegrationScopeGrid scopes={grantedScopes} />
                  </div>
                );
              })}
            </IntegrationPermissions>
          </FramePanel>
        </Frame>
      )}
      {config && error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
      {notice && <Alert variant="success"><AlertDescription>{notice}</AlertDescription></Alert>}
    </div>
  );

  return { content, footer, busy };
}
