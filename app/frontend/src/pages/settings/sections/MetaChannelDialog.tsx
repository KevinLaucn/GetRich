import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Check, CircleCheck, Copy, ExternalLink, RefreshCw, ShieldCheck } from 'lucide-react';
import { notify } from '@/components/common/notifications';
import { Alert, AlertDescription } from '@/components/reui/alert';
import { Badge } from '@/components/reui/badge';
import { Button } from '@/components/ui/button';
import { WorkspaceInput } from '@/components/common/WorkspaceField';
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group';
import { Separator } from '@/components/ui/separator';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { integrationDialogFooter } from '@/features/integrations/integration-dialog-chrome';
import { WorkspaceSecretInput } from '@/components/common/WorkspaceSecretInput';
import { Switch } from '@/components/ui/switch';
import type { MetaIntegrationConfigurationResponse } from '@/services/http-client';
import {
  configureFacebookWebhook,
  readFacebookWebhook,
  fetchMetaFacebookConfig,
  fetchMetaInstagramConfig,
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
  onSaved?: () => void;
}

export function useMetaChannelConfiguration({
  open,
  onOpenChange,
  channel,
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
    setError('');
    setAppSecret('');
    setVerifyToken('');
    try {
      const data = isFacebook
        ? await fetchMetaFacebookConfig(controller.signal)
        : await fetchMetaInstagramConfig(controller.signal);
      if (!current()) return;
      receive(data);
      if (conflictMessage) setError(conflictMessage);
    } catch {
      if (!current()) return;
      setConfig(null);
      setError(conflictMessage ? conflictMessage + ' 暂无法读取最新配置，请重试。' : '暂时无法读取 Meta 官方接入配置，请稍后重试。');
    } finally {
      if (current()) setLoading(false);
    }
  }, [isFacebook, scope]);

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

  async function handleSave(disconnect = false) {
    const version = epoch.current;
    if (!config || writeEpoch.current === version) return;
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
      if (scope === getMemoryCacheScope()) onSaved?.();
      if (!current()) return;
      receive(updated);
      if (disconnect) notify.success({
        title: `已清除 ${isFacebook ? 'Facebook' : 'Instagram'} 本地账号授权`,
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
    ? !config.enabled ? '已暂停，保留授权' : config.connectedAccounts > 0
      ? `已验证 ${config.connectedAccounts} 个官方账号`
      : '已保存授权，待验证或重新授权'
    : '尚未授权或授权已过期';

  const footer = (
    <div className={integrationDialogFooter}>
      <span role="status" className="flex items-center gap-1 text-xs text-muted-foreground">
        {loading ? <><Spinner className="size-3.5" /> 读取配置</>
          : !config ? '配置读取失败'
          : dirty ? '有未保存的修改'
          : config.configured ? <><CircleCheck className="size-3.5 text-success-foreground" /> 配置已保存</>
          : '请先保存配置'}
      </span>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={() => onOpenChange(false)}>关闭</Button>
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
    </div>
  );

  const content = (
    <div className="grid min-w-0 gap-4 px-5 py-4">
      {loading && !config ? (
        <div className="grid gap-3">
          <Skeleton className="h-6 w-1/2" />
          {Array.from({ length: isFacebook ? 4 : 6 }, (_, index) => (
            <div className="grid gap-1.5" key={index}>
              <Skeleton className="h-4 w-1/3" />
              <Skeleton className="h-8 w-full" />
            </div>
          ))}
          <Skeleton className="h-20 w-full" />
        </div>
      ) : config ? (
        <>
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <span className="text-sm font-medium">启用官方接入</span>
              <Switch checked={enabled} disabled={loading || busy} onCheckedChange={setEnabled} aria-label={`启用 ${title}`} />
            </div>
            <div className="flex min-w-0 items-center gap-2">
              <Badge variant={config.hasAccessToken && config.enabled && config.connectedAccounts > 0 ? 'success-light' : 'outline'}>
                {connectedLabel}
              </Badge>
              <Button type="button" size="icon-sm" variant="ghost" aria-label="刷新官方接入状态" disabled={loading || busy || dirty} onClick={() => void loadConfig()}>
                {loading ? <Spinner aria-hidden="true" /> : <RefreshCw aria-hidden="true" />}
              </Button>
            </div>
          </div>
          <Separator />
          <section aria-label="应用凭据" className="grid min-w-0 gap-3">
            <h3 className="text-sm font-medium">{title}</h3>
            <div className="grid gap-1.5">
              <label htmlFor="metaAppId" className="text-sm font-medium">App ID</label>
              <WorkspaceInput id="metaAppId" value={appId} inputMode="numeric" autoComplete="off"
                onChange={(e) => { setAppId(e.target.value); setConfirmNever(false); setReuseSecret(false); }}
                placeholder="输入 Meta App ID" disabled={loading || busy} />
            </div>
            <div className="grid gap-1.5">
              <label htmlFor="metaConfigId" className="text-sm font-medium">
                {isFacebook ? 'Facebook Login for Business 配置 ID（可选）' : 'Unified Login 配置 ID（必填）'}
              </label>
              <WorkspaceInput id="metaConfigId" inputMode="numeric" autoComplete="off" value={configId}
                onChange={(e) => { setConfigId(e.target.value); setConfirmNever(false); }}
                placeholder={isFacebook ? '仅支持用户令牌配置，勿填 Instagram 配置 ID' : '输入 Instagram config_id'}
                disabled={loading || busy} />
            </div>
            {!isFacebook && (
              <label className="flex items-center gap-2 text-sm">
                <Switch checked={reuseSecret} disabled={loading || busy || !appId.trim()}
                  onCheckedChange={(checked: boolean) => { setReuseSecret(checked); setAppSecret(''); }} />
                本次保存时使用 Facebook 已保存的同一应用密钥
              </label>
            )}
            <div className="grid gap-1.5">
              <label htmlFor="metaAppSecret" className="text-sm font-medium">App Secret</label>
              <WorkspaceSecretInput
                id="metaAppSecret" label="App Secret" value={appSecret} onChange={setAppSecret}
                placeholder={reuseSecret ? '服务器核对 App ID 后复制一次' : sameApp && config.hasAppSecret ? '已保存，输入新密钥可替换' : '输入 Meta App Secret'}
                disabled={loading || busy || reuseSecret}
              />
            </div>
            <div className="grid gap-1.5">
              <label htmlFor="metaVerifyToken" className="text-sm font-medium">Webhook Verify Token</label>
              <WorkspaceSecretInput
                id="metaVerifyToken" label="Webhook Verify Token" value={verifyToken} onChange={setVerifyToken}
                placeholder={config.hasVerifyToken ? '已保存，输入新令牌可替换' : '尚未保存，请与开发者后台使用相同的验证令牌'}
                disabled={loading || busy}
              />
              <small className="text-muted-foreground">密钥和验证令牌由服务端加密保存，留空保留原值。</small>
            </div>
            {!isFacebook && (
              <label className="flex items-center gap-2 text-sm">
                <Switch checked={confirmNever} disabled={loading || busy || !configId.trim()} onCheckedChange={setConfirmNever} />
                已在此配置中确认系统用户令牌设为「永不」过期
              </label>
            )}
            {(config.hasAccessToken || config.grants.length > 0) && (
              <small className="text-muted-foreground">更换应用、密钥、配置 ID 或令牌期限设置会清除本渠道所有账号授权。</small>
            )}
          </section>
          <Separator />
          <section aria-label="授权权限" className="grid min-w-0 gap-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="flex items-center gap-2 text-sm font-medium"><ShieldCheck className="size-4 text-muted-foreground" /> 授权权限</h3>
              <Badge variant="secondary">聊天所需 · {requiredScopes.length} 项</Badge>
            </div>
            <div className="flex min-w-0 flex-wrap gap-2">
              {requiredScopes.map((permission) => (
                <Badge key={permission} variant="outline" className="max-w-full whitespace-normal break-all">{permission}</Badge>
              ))}
            </div>
            {config.grants.map((grant, index) => (
              <div key={index} className="grid min-w-0 gap-1 break-all text-sm">
                <span>授权组 {index + 1} · {grant.accounts} 个账号 · {grant.expiresAtMs
                  ? (grant.expiresAtMs <= Date.now() ? '已过期' : new Date(grant.expiresAtMs).toLocaleString() + ' 到期')
                  : grant.nonExpiring ? '无固定期限，可被撤销' : '期限待核实'}</span>
                <small className="text-muted-foreground">授权时已授予 {grant.grantedScopes.join('、')}</small>
              </div>
            ))}
            <div className="grid min-w-0 gap-1.5">
              <label htmlFor="metaOAuthUrl" className="text-sm font-medium">OAuth 回调地址</label>
              <WorkspaceInput id="metaOAuthUrl" readOnly value={config.oauthCallbackUrl} onFocus={(e) => e.target.select()} />
            </div>
            {config.webhookUrl && (
              <div className="grid min-w-0 gap-1.5">
                <label htmlFor="metaWebhookUrl" className="text-sm font-medium">Webhook 回调地址</label>
                <InputGroup className="bg-muted">
                  <InputGroupInput id="metaWebhookUrl" readOnly value={config.webhookUrl} className="font-mono text-xs min-w-0" />
                  <InputGroupAddon align="inline-end">
                    <InputGroupButton type="button" size="xs" aria-label="复制 Webhook 回调地址" onClick={copyWebhook}>
                      {callbackCopied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                      {callbackCopied ? '已复制' : '复制'}
                    </InputGroupButton>
                  </InputGroupAddon>
                </InputGroup>
              </div>
            )}
            {isFacebook ? (
              <div className="flex flex-wrap gap-2">
                <Button type="button" variant="outline" size="sm" disabled={loading || busy || dirty || !config.hasAppSecret}
                  onClick={() => void handleWebhook(false)}>检查 Page 订阅</Button>
                <Button type="button" variant="outline" size="sm" disabled={!canAuthorize}
                  onClick={() => setConfirmAction('webhook')}>配置 Page 订阅</Button>
              </div>
            ) : (
              <small className="text-muted-foreground">请在 Meta 开发者后台配置 Instagram Webhook，订阅 messages 和 messaging_seen。</small>
            )}
            {(config.hasAccessToken || config.grants.length > 0) && (
              <Button type="button" variant="outline" size="sm" className="justify-self-start" disabled={dirty || loading || busy}
                onClick={() => setConfirmAction('disconnect')}>断开本地授权</Button>
            )}
            {confirmAction && !dirty && (
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <span>{confirmAction === 'webhook'
                  ? '将向 Meta 提交当前应用的 Page 回调和消息、回显、送达、已读订阅。'
                  : '将清除本渠道所有账号令牌并停用连接，平台上的授权仍保留。'}</span>
                <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => setConfirmAction(null)}>取消</Button>
                <Button type="button" size="sm" disabled={busy}
                  onClick={() => confirmAction === 'webhook' ? void handleWebhook(true) : void handleSave(true)}>
                  {confirmAction === 'webhook' ? '确认配置' : '确认断开'}
                </Button>
              </div>
            )}
          </section>
        </>
      ) : null}
      {error && <Alert variant="error"><AlertDescription>{error}</AlertDescription></Alert>}
      {notice && <Alert variant="success"><AlertDescription>{notice}</AlertDescription></Alert>}
    </div>
  );

  return { content, footer, busy };
}
