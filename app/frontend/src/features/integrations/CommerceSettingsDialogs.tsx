import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Check, CircleAlert, CircleCheck, Copy, ExternalLink, Link2Off, RefreshCw, ShieldCheck } from 'lucide-react';
import { Modal } from '@/components/common/Modal';
import { Alert, AlertDescription } from '@/components/reui/alert';
import { Badge } from '@/components/reui/badge';
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group';
import { Separator } from '@/components/ui/separator';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { getMemoryCacheScope } from '@/lib/query-client';
import {
  type AmazonAdsConfigurationResponse,
  type AmazonAdsVerifyResponse,
  type AmazonSpApiConfigurationResponse,
  type AmazonSpApiTestResponse,
  type ApiContractError,
  type CommerceAmazonRegion,
  type EtsyConfigurationResponse,
  type EtsyVerifyResponse,
  type MedusaConfigurationResponse,
  type MedusaTestResponse,
} from '@/services/http-client';
import { commerceIntegrationsApi } from '@/services/integrations/commerce';
import { refreshIntegrationAfterWrite } from '@/services/integrations/connection-state';
import type { IntegrationCardApp } from './IntegrationCard';
import {
  IntegrationDialogIdentity,
  IntegrationSecretInput,
  integrationDialogFooter,
} from './integration-dialog-chrome';

import { useCredentialReveal } from './useCredentialReveal';

const amazonRegionOptions: { value: CommerceAmazonRegion; label: string }[] = [
  { value: 'na', label: '北美 (NA)' },
  { value: 'eu', label: '欧洲 (EU)' },
  { value: 'fe', label: '远东 (FE)' },
];

const commerceErrorMessages: Record<string, string> = {
  invalid_credentials: '服务商拒绝了提供的凭据或刷新令牌。',
  insufficient_access: '凭据或令牌缺少所需的只读权限。',
  rate_limited: '上游 API 请求过于频繁，请稍后重试。',
  invalid_url: '服务地址格式无效，仅允许标准 HTTPS 根域名。',
  forbidden_outbound_target: '安全策略拦截：禁止访问本地、内网或保留地址，且不允许自动跳转。',
  dns_resolution_failed: '无法解析指定的服务域名。',
  invalid_key: 'API Key 格式无效或被拒绝（请确认使用的是 Admin Secret API Key 而非 Publishable Key）。',
  unavailable: '暂时无法连接外部服务，请稍后重试。',
  integration_changed: '配置已在其他窗口更新，请关闭后重新打开。',
  integration_disabled: '集成服务已停用，请启用服务后再授权。',
  invalid_request: '输入参数有误，请检查必填字段格式。',
};


function statusBadge(configured?: boolean, enabled?: boolean, health?: string, authorized?: boolean) {
  if (!configured) return '未配置';
  if (enabled === false) return '已停用';
  if (authorized === false) return '未授权';
  if (health === 'healthy') return '已连接';
  if (health === 'error' || health === 'auth_expired') return '验证失败';
  return '待验证';
}

// ============================================================================
// Amazon SP-API
// ============================================================================

export function AmazonSpApiSettingsDialog({
  app,
  canManage,
  active,
  initiallyOpen = false,
}: {
  app: IntegrationCardApp;
  canManage: boolean;
  active: boolean;
  initiallyOpen?: boolean;
}) {
  const [open, setOpen] = useState(canManage && initiallyOpen);
  const [loading, setLoading] = useState(false);
  const [loadedScope, setLoadedScope] = useState<string | null>(null);
  const [loadError, setLoadError] = useState('');
  const [config, setConfig] = useState<AmazonSpApiConfigurationResponse | null>(null);
  const [authorizationId, setAuthorizationId] = useState('');
  const [authorizationName, setAuthorizationName] = useState('');
  const [sellerId, setSellerId] = useState('');
  const [makeDefault, setMakeDefault] = useState(false);
  const selectedAuthorization = config?.authorizations.find((a) => a.id === authorizationId);
  const [region, setRegion] = useState<CommerceAmazonRegion>('na');
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [refreshToken, setRefreshToken] = useState('');
  const [selectedMarketplaceId, setSelectedMarketplaceId] = useState('');
  const [testResult, setTestResult] = useState<AmazonSpApiTestResponse | null>(null);
  const [busy, setBusy] = useState<'test' | 'save' | null>(null);
  const [error, setError] = useState('');
  const [savedNotice, setSavedNotice] = useState(false);

  const secretReveal = useCredentialReveal('amazon_sp_client_secret', config?.revision, open && canManage && !loading);
  const dialogReady = loadedScope !== null && loadedScope === secretReveal.accountScope;
  const tokenReveal = useCredentialReveal('amazon_sp_refresh_token', config?.revision, open && canManage && !loading && selectedAuthorization?.region === region && config?.clientId === clientId, authorizationId || undefined);

  useEffect(() => {
    if (!open || !canManage || !active) {
      if (open && !active) setOpen(false);
      setLoadedScope(null);
      return undefined;
    }
    const controller = new AbortController();
    setLoading(true);
    setLoadError('');
    setError('');
    setTestResult(null);
    setSavedNotice(false);
    setClientSecret('');
    setRefreshToken('');
    secretReveal.clear();
    tokenReveal.clear();
    void commerceIntegrationsApi
      .getAmazonSpApi(controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        setConfig(data);
        const selected = data.authorizations.find((a) => a.id === data.defaultAuthorizationId);
        setAuthorizationId(selected?.id ?? '');
        setAuthorizationName(selected?.name ?? '默认授权');
        setSellerId(selected?.sellerId ?? '');
        setMakeDefault(true);
        setRegion(selected?.region ?? data.region);
        setClientId(data.clientId ?? '');
        setSelectedMarketplaceId(data.selectedMarketplaceId ?? '');
      })
      .catch(() => {
        if (!controller.signal.aborted) setLoadError('暂时无法读取 Amazon SP-API 配置。');
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoading(false);
          setLoadedScope(secretReveal.accountScope);
        }
      });
    return () => controller.abort();
  }, [open, canManage, active, secretReveal.accountScope]);

  const marketplaces = testResult
    ? testResult.marketplaces
    : selectedAuthorization?.region === region && config?.clientId === clientId.trim() && !clientSecret.trim() && !refreshToken.trim()
      ? selectedAuthorization.marketplaces : [];

  const appCredentialChanged = clientId.trim() !== (config?.clientId ?? '');
  const needsClientSecret = !config?.hasClientSecret || appCredentialChanged;
  const needsRefreshToken = !selectedAuthorization?.hasRefreshToken || selectedAuthorization.region !== region || appCredentialChanged;
  const canSubmit = Boolean(config && !loadError && !loading && busy === null && clientId.trim() && (!needsClientSecret || clientSecret.trim()) && (!needsRefreshToken || refreshToken.trim()));
  const participatingMarketplaces = marketplaces.filter((marketplace) => marketplace.isParticipating);
  const authorizationBadge = testResult
    ? testResult.state === 'verified' ? '验证通过' : '验证未通过'
    : selectedAuthorization && !needsRefreshToken && !clientSecret.trim() && !refreshToken.trim()
      ? statusBadge(true, config?.enabled, selectedAuthorization.health)
      : '未验证';

  function selectAuthorization(id: string) {
    const selected = config?.authorizations.find((a) => a.id === id);
    setAuthorizationId(selected?.id ?? '');
    setAuthorizationName(selected?.name ?? '');
    setSellerId(selected?.sellerId ?? '');
    setRegion(selected?.region ?? 'na');
    setSelectedMarketplaceId(selected?.selectedMarketplaceId ?? '');
    setMakeDefault(!config?.configured || id === config?.defaultAuthorizationId);
    setRefreshToken('');
    setTestResult(null);
    setSavedNotice(false);
    tokenReveal.clear();
  }

  async function handleTest() {
    setBusy('test');
    setError('');
    setSavedNotice(false);
    setTestResult(null);
    try {
      const res = await commerceIntegrationsApi.testAmazonSpApi({
        region,
        authorizationId: authorizationId || undefined,
        newAuthorization: !authorizationId,
        clientId: clientId.trim() || undefined,
        clientSecret: clientSecret.trim() || undefined,
        refreshToken: refreshToken.trim() || undefined,
      });
      setTestResult(res);
      if (!res.marketplaces.some((mp) => mp.isParticipating && mp.marketplaceId === selectedMarketplaceId)) {
        setSelectedMarketplaceId(res.marketplaces.find((mp) => mp.isParticipating)?.marketplaceId ?? '');
      }
    } catch (err) {
      const code = (err as ApiContractError)?.code ?? '';
      setError(commerceErrorMessages[code] ?? 'SP-API 只读验证失败。');
    } finally {
      setBusy(null);
    }
  }

  async function handleSave() {
    if (!authorizationName.trim()) {
      setError('请输入授权名称。');
      return;
    }
    if (!authorizationId && !refreshToken.trim()) {
      setError('新授权需要填写 Refresh Token。');
      return;
    }
    if (!clientId.trim()) {
      setError('请填写 LWA Client ID。');
      return;
    }
    if (!config?.configured && (!clientSecret.trim() || !refreshToken.trim())) {
      setError('首次配置请填写 LWA Client Secret 与 Refresh Token。');
      return;
    }
    setBusy('save');
    setError('');
    setSavedNotice(false);
    try {
      const updated = await commerceIntegrationsApi.saveAmazonSpApi({
        region,
        authorizationId: authorizationId || undefined,
        newAuthorization: !authorizationId,
        name: authorizationName.trim(),
        sellerId: sellerId.trim(),
        makeDefault,
        clientId: clientId.trim(),
        clientSecret: clientSecret.trim() || undefined,
        refreshToken: refreshToken.trim() || undefined,
        selectedMarketplaceId: selectedMarketplaceId.trim() || undefined,
        revision: config?.revision ?? null,
      });
      setConfig(updated);
      const selected = updated.authorizations.find((a) => a.id === authorizationId)
        ?? updated.authorizations[updated.authorizations.length - 1];
      setAuthorizationId(selected?.id ?? '');
      setAuthorizationName(selected?.name ?? '');
      setSellerId(selected?.sellerId ?? '');
      setMakeDefault(selected?.id === updated.defaultAuthorizationId);
      setClientSecret('');
      setRefreshToken('');
      secretReveal.clear();
      tokenReveal.clear();
      setSelectedMarketplaceId(selected?.selectedMarketplaceId ?? '');
      setSavedNotice(true);
      await refreshIntegrationAfterWrite('lifecycle');
    } catch (err) {
      const code = (err as ApiContractError)?.code ?? '';
      setError(commerceErrorMessages[code] ?? '保存配置失败，请检查凭据与区域设置。');
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={!canManage}
        aria-busy={open && !dialogReady || undefined}
        onClick={() => {
          setLoadedScope(null);
          setOpen(!open);
        }}
      >
        {open && !dialogReady ? <><Spinner className="size-3.5" /> 取消读取</> : '配置'}
      </Button>
      {canManage && open && active && dialogReady ? (
        <Modal
          close={() => {
            secretReveal.clear();
            tokenReveal.clear();
            setOpen(false);
          }}
          bodyLayout="flush"
          width="wide"
          title={`配置 ${app.name ?? 'Amazon SP-API'}`}
          footer={
            <div className={integrationDialogFooter}>
              <span role="status" className="flex items-center gap-1 text-xs text-muted-foreground">
                {loading ? <><Spinner className="size-3.5" /> 读取配置</> : config?.configured ? '私有应用 · 手动授权' : '请填写应用凭据'}
              </span>
              <div className="flex items-center gap-2">
                <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(false)}>
                  关闭
                </Button>
                <Button type="button" size="sm" variant="outline" disabled={!canSubmit} onClick={handleTest}>
                  {busy === 'test' ? <Spinner className="size-3.5" /> : <RefreshCw className="size-3.5" />}
                  验证连接
                </Button>
                <Button type="button" size="sm" disabled={!canSubmit || !authorizationName.trim()} onClick={handleSave}>
                  {busy === 'save' ? <Spinner className="mr-1.5 size-3.5" /> : null}
                  保存配置
                </Button>
              </div>
            </div>
          }
        >
          <div className="grid gap-4 px-5 py-4">
            <IntegrationDialogIdentity
              id={app.id}
              name={app.name ?? 'Amazon SP-API'}
              purpose={app.purpose}
              badge={statusBadge(config?.configured, config?.enabled, config?.health)}
            />
            {loadError ? (
              <Alert variant="error"><CircleAlert className="size-4" /><AlertDescription>{loadError}</AlertDescription></Alert>
            ) : config ? (
              <>
                <section className="grid gap-3" aria-label="应用凭据">
                  <h3 className="text-sm font-medium">应用凭据</h3>
                  <div className="grid gap-1.5">
                    <label htmlFor="sp-client-id" className="text-sm font-medium">LWA Client ID</label>
                    <Input id="sp-client-id" name="sp-client-id" autoComplete="off" data-lpignore="true" data-1p-ignore="true"
                      value={clientId} disabled={busy !== null} placeholder="输入 LWA Client ID"
                      onChange={(e: React.ChangeEvent<HTMLInputElement>) => { setClientId(e.target.value); setTestResult(null); secretReveal.clear(); tokenReveal.clear(); }} />
                  </div>
                  <div className="grid gap-1.5">
                    <label htmlFor="sp-client-secret" className="text-sm font-medium">LWA Client Secret</label>
                    <IntegrationSecretInput id="sp-client-secret" label="Client Secret" value={clientSecret}
                      saved={!needsClientSecret} revealed={secretReveal.revealed} revealBusy={secretReveal.busy}
                      required={needsClientSecret} disabled={busy !== null}
                      placeholder={needsClientSecret ? '输入 LWA Client Secret' : '已保存，留空保留'}
                      onToggleReveal={secretReveal.toggle} onClearReveal={secretReveal.clear}
                      onChange={(value) => { setClientSecret(value); setTestResult(null); }} />
                  </div>
                </section>
                <Separator />
                <section className="grid gap-3" aria-label="卖家授权">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="flex items-center gap-2 text-sm font-medium"><ShieldCheck className="size-4 text-muted-foreground" /> 卖家授权</h3>
                    <Badge variant="outline" size="default" radius={undefined} render={undefined} className={undefined}>{authorizationBadge}</Badge>
                  </div>
                  {config.authorizations.length > 0 ? (
                    <div className="grid gap-1.5">
                      <label htmlFor="sp-authorization" className="text-sm font-medium">授权记录</label>
                      <Select value={authorizationId || 'new'} disabled={busy !== null} onValueChange={(v: string | null) => { if (v) selectAuthorization(v); }}>
                        <SelectTrigger id="sp-authorization"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          {config.authorizations.map((a) => (
                            <SelectItem key={a.id} value={a.id}>
                              {a.name} · {a.region.toUpperCase()}{a.id === config.defaultAuthorizationId ? '（默认）' : ''}
                            </SelectItem>
                          ))}
                          <SelectItem value="new">新增卖家授权</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  ) : null}
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="grid gap-1.5">
                      <label htmlFor="sp-authorization-name" className="text-sm font-medium">授权名称</label>
                      <Input id="sp-authorization-name" value={authorizationName} disabled={busy !== null} placeholder="例如：北美、日本" onChange={(e) => setAuthorizationName(e.target.value)} />
                    </div>
                    <div className="grid gap-1.5">
                      <label htmlFor="sp-region" className="text-sm font-medium">区域</label>
                      <Select value={region} disabled={busy !== null} onValueChange={(value: string | null) => {
                        if (!value) return;
                        setRegion(value as CommerceAmazonRegion); setSelectedMarketplaceId(''); tokenReveal.clear(); setTestResult(null);
                      }}>
                        <SelectTrigger id="sp-region"><SelectValue /></SelectTrigger>
                        <SelectContent>{amazonRegionOptions.map((item) => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}</SelectContent>
                      </Select>
                    </div>
                  </div>
                  <div className="grid gap-1.5">
                    <label htmlFor="sp-seller" className="text-sm font-medium">Seller ID <span className="text-xs font-normal text-muted-foreground">可选</span></label>
                    <Input id="sp-seller" value={sellerId} disabled={busy !== null} onChange={(e) => setSellerId(e.target.value)} />
                  </div>
                  <div className="grid gap-1.5">
                    <label htmlFor="sp-refresh-token" className="text-sm font-medium">Refresh Token</label>
                    <IntegrationSecretInput id="sp-refresh-token" label="Refresh Token" value={refreshToken}
                      saved={!needsRefreshToken} revealed={tokenReveal.revealed} revealBusy={tokenReveal.busy}
                      required={needsRefreshToken} disabled={busy !== null}
                      placeholder={needsRefreshToken ? '输入卖家自授权令牌' : '已保存，留空保留'}
                      onToggleReveal={tokenReveal.toggle} onClearReveal={tokenReveal.clear}
                      onChange={(value) => { setRefreshToken(value); setTestResult(null); }} />
                    {needsRefreshToken && <small className="text-muted-foreground">在 Seller Central 完成私有应用自授权后填入。</small>}
                  </div>
                  <label className="flex items-center gap-2 text-sm">
                    <Checkbox checked={makeDefault} disabled={busy !== null || authorizationId === config.defaultAuthorizationId || !config.configured} onCheckedChange={(value: boolean) => setMakeDefault(value === true)} />
                    设为默认授权
                  </label>
                </section>
                <Separator />
                <section className="grid gap-3" aria-label="已参与站点">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-sm font-medium">已参与站点</h3>
                    <Badge variant="secondary" size="default" radius={undefined} render={undefined} className={undefined}>{participatingMarketplaces.length} 个</Badge>
                  </div>
                  {participatingMarketplaces.length > 0 ? (
                    <>
                      <div className="flex flex-wrap gap-2">
                        {participatingMarketplaces.map((mp) => (
                          <Badge key={mp.marketplaceId} variant="success-light" size="default" radius={undefined} render={undefined} className={undefined}><Check />{mp.name} · {mp.countryCode}</Badge>
                        ))}
                      </div>
                      <div className="grid gap-1.5">
                        <label htmlFor="sp-marketplace" className="text-sm font-medium">默认站点</label>
                        <Select value={selectedMarketplaceId} disabled={busy !== null} onValueChange={(value: string | null) => {
                          if (value) setSelectedMarketplaceId(value);
                        }}>
                          <SelectTrigger id="sp-marketplace"><SelectValue placeholder="选择卖家站点" /></SelectTrigger>
                          <SelectContent>
                            {participatingMarketplaces.map((mp) => <SelectItem key={mp.marketplaceId} value={mp.marketplaceId}>{mp.name} ({mp.countryCode} · {mp.marketplaceId})</SelectItem>)}
                          </SelectContent>
                        </Select>
                      </div>
                    </>
                  ) : <small className="text-muted-foreground">验证连接后显示 Amazon 返回的实际站点。</small>}
                </section>

                  {secretReveal.revealError || tokenReveal.revealError ? (
                    <Alert variant="error">
                      <CircleAlert className="size-4" />
                      <AlertDescription>{secretReveal.revealError || tokenReveal.revealError}</AlertDescription>
                    </Alert>
                  ) : null}

                  {testResult ? (
                    <Alert variant={testResult.state === 'verified' ? 'success' : 'error'}>
                      {testResult.state === 'verified' ? <CircleCheck className="size-4" /> : <CircleAlert className="size-4" />}
                      <AlertDescription>{testResult.message}</AlertDescription>
                    </Alert>
                  ) : null}

                  {savedNotice ? (
                    <Alert variant="success">
                      <CircleCheck className="size-4" />
                      <AlertDescription>Amazon SP-API 配置已保存。</AlertDescription>
                    </Alert>
                  ) : null}

                  {error ? (
                    <Alert variant="error">
                      <CircleAlert className="size-4" />
                      <AlertDescription>{error}</AlertDescription>
                    </Alert>
                  ) : null}
              </>
            ) : null}
          </div>
        </Modal>
      ) : null}
    </>
  );
}

// A write belongs to the account even if its dialog closes. Only the opening
// that started it may update the form or navigate to an OAuth provider.
function commerceAction(controller: AbortController | null, accountScope: string) {
  if (!controller) return null;
  const { signal } = controller;
  const current = () => !signal.aborted && accountScope === getMemoryCacheScope();
  if (!current()) return null;
  return {
    signal,
    current,
    refreshLifecycle: () => accountScope === getMemoryCacheScope()
      ? refreshIntegrationAfterWrite('lifecycle')
      : undefined,
  };
}

// ============================================================================
// Amazon Ads
// ============================================================================

export function AmazonAdsSettingsDialog({
  app,
  canManage,
  active,
  initiallyOpen = false,
}: {
  app: IntegrationCardApp;
  canManage: boolean;
  active: boolean;
  initiallyOpen?: boolean;
}) {
  const [open, setOpen] = useState(canManage && initiallyOpen);
  const [loading, setLoading] = useState(false);
  const [loadedScope, setLoadedScope] = useState<string | null>(null);
  const [loadError, setLoadError] = useState('');
  const [config, setConfig] = useState<AmazonAdsConfigurationResponse | null>(null);
  const [region, setRegion] = useState<CommerceAmazonRegion>('na');
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [selectedProfileId, setSelectedProfileId] = useState('');
  const [verifyResult, setVerifyResult] = useState<AmazonAdsVerifyResponse | null>(null);
  const [busy, setBusy] = useState<'save' | 'oauth' | 'verify' | 'disconnect' | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [callbackCopied, setCallbackCopied] = useState(false);
  const configRead = useRef<AbortController | null>(null);

  const secretReveal = useCredentialReveal('amazon_ads_client_secret', config?.revision, open && canManage && !loading);
  const dialogReady = loadedScope !== null && loadedScope === secretReveal.accountScope;

  const loadConfig = (signal: AbortSignal, initial = false) => {
    setLoading(true);
    setLoadError('');
    void commerceIntegrationsApi
      .getAmazonAds(signal)
      .then((data) => {
        if (signal.aborted) return;
        setConfig(data);
        setRegion(data.region);
        setClientId(data.clientId ?? '');
        setSelectedProfileId(data.selectedProfileId ?? '');
      })
      .catch(() => {
        if (!signal.aborted) setLoadError('暂时无法读取 Amazon Ads 配置。');
      })
      .finally(() => {
        if (!signal.aborted) {
          setLoading(false);
          if (initial) setLoadedScope(secretReveal.accountScope);
        }
      });
  };

  useLayoutEffect(() => {
    if (!open || !canManage || !active) {
      if (open && !active) setOpen(false);
      setLoadedScope(null);
      return undefined;
    }
    const controller = new AbortController();
    configRead.current = controller;
    setConfig(null);
    setBusy(null);
    setError('');
    setNotice('');
    setCallbackCopied(false);
    setVerifyResult(null);
    setClientSecret('');
    secretReveal.clear();
    loadConfig(controller.signal, true);
    return () => controller.abort();
  }, [open, canManage, active, secretReveal.accountScope]);

  const profiles = verifyResult?.profiles ?? config?.profiles ?? [];
  const appCredentialChanged = clientId.trim() !== (config?.clientId ?? '');
  const needsClientSecret = !config?.hasClientSecret || appCredentialChanged || region !== config?.region;
  const configDirty = appCredentialChanged || Boolean(clientSecret.trim()) || region !== config?.region || selectedProfileId !== (config?.selectedProfileId ?? '');
  const ready = Boolean(config && !loading && !loadError && busy === null);
  const canSave = ready && Boolean(clientId.trim() && (!needsClientSecret || clientSecret.trim()));
  const canConnect = ready && Boolean(config?.configured && config.enabled && !configDirty);

  async function copyCallback() {
    const action = commerceAction(configRead.current, secretReveal.accountScope);
    if (!action || !config?.callbackUrl) return;
    try {
      await navigator.clipboard.writeText(config.callbackUrl);
      if (!action.current()) return;
      setCallbackCopied(true);
    } catch {
      if (action.current()) setError('复制失败，请手动选择回调地址。');
    }
  }

  async function handleSave() {
    const action = commerceAction(configRead.current, secretReveal.accountScope);
    if (!action) return;
    if (!clientId.trim()) {
      setError('请填写 Amazon Ads LWA Client ID。');
      return;
    }
    if (!config?.configured && !clientSecret.trim()) {
      setError('首次配置请填写 LWA Client Secret。');
      return;
    }
    setBusy('save');
    setError('');
    setNotice('');
    try {
      const updated = await commerceIntegrationsApi.saveAmazonAds({
        region,
        clientId: clientId.trim(),
        clientSecret: clientSecret.trim() || undefined,
        selectedProfileId: selectedProfileId.trim() || null,
        revision: config?.revision ?? null,
      });
      if (action.current()) {
        setConfig(updated);
        setClientSecret('');
        secretReveal.clear();
        setNotice('Amazon Ads 应用配置已保存。');
      }
      await action.refreshLifecycle();
    } catch (err) {
      const code = (err as ApiContractError)?.code ?? '';
      if (action.current()) setError(commerceErrorMessages[code] ?? '保存配置失败。');
    } finally {
      if (action.current()) setBusy(null);
    }
  }

  async function handleStartOAuth() {
    const action = commerceAction(configRead.current, secretReveal.accountScope);
    if (!action) return;
    setBusy('oauth');
    setError('');
    setNotice('');
    try {
      const res = await commerceIntegrationsApi.startAmazonAdsOAuth();
      if (action.current()) window.location.assign(res.authorizationUrl);
    } catch (err) {
      if (!action.current()) return;
      const code = (err as ApiContractError)?.code ?? '';
      setError(commerceErrorMessages[code] ?? '请先保存 Client ID 与 Client Secret 后再发起授权。');
      setBusy(null);
    }
  }

  async function handleVerify() {
    const action = commerceAction(configRead.current, secretReveal.accountScope);
    if (!action) return;
    setBusy('verify');
    setError('');
    setNotice('');
    try {
      const res = await commerceIntegrationsApi.verifyAmazonAds();
      if (action.current()) {
        setVerifyResult(res);
        loadConfig(action.signal);
      }
      await action.refreshLifecycle();
    } catch (err) {
      const code = (err as ApiContractError)?.code ?? '';
      if (action.current()) setError(commerceErrorMessages[code] ?? '验证广告 Profile 失败。');
    } finally {
      if (action.current()) setBusy(null);
    }
  }

  async function handleDisconnect() {
    const action = commerceAction(configRead.current, secretReveal.accountScope);
    if (!action) return;
    setBusy('disconnect');
    setError('');
    setNotice('');
    try {
      const res = await commerceIntegrationsApi.disconnectAmazonAds();
      if (action.current()) {
        setNotice(res.message);
        setVerifyResult(null);
        setSelectedProfileId('');
        loadConfig(action.signal);
      }
      await action.refreshLifecycle();
    } catch {
      if (action.current()) setError('断开本地授权失败。');
    } finally {
      if (action.current()) setBusy(null);
    }
  }

  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={!canManage}
        aria-busy={open && !dialogReady || undefined}
        onClick={() => {
          setLoadedScope(null);
          setOpen(!open);
        }}
      >
        {open && !dialogReady ? <><Spinner className="size-3.5" /> 取消读取</> : '配置'}
      </Button>
      {canManage && open && active && dialogReady ? (
        <Modal
          close={() => {
            secretReveal.clear();
            setOpen(false);
          }}
          bodyLayout="flush"
          width="wide"
          title={`配置 ${app.name ?? 'Amazon Ads'}`}
          footer={
            <div className={integrationDialogFooter}>
              <span role="status" className="flex items-center gap-1 text-xs text-muted-foreground">
                {loading ? <><Spinner className="size-3.5" /> 读取配置</> : config?.configured && !configDirty
                  ? <><CircleCheck className="size-3.5 text-success-foreground" /> 配置已保存</>
                  : config?.configured ? '有未保存的修改' : '请先保存配置'}
              </span>
              <div className="flex flex-wrap items-center gap-2">
                <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(false)}>关闭</Button>
                <Button type="button" variant="outline" size="sm" disabled={!canSave} onClick={handleSave}>
                  {busy === 'save' ? <Spinner className="size-3.5" /> : null} 保存配置
                </Button>
                <Button type="button" size="sm" disabled={!canConnect} onClick={handleStartOAuth}>
                  {config?.authorized ? '重新授权' : '连接 Amazon Ads'}
                  {busy === 'oauth' ? <Spinner className="size-3.5" /> : <ExternalLink className="size-3.5" />}
                </Button>
              </div>
            </div>
          }
        >
          <div className="grid gap-4 px-5 py-4">
            <IntegrationDialogIdentity
              id={app.id}
              name={app.name ?? 'Amazon Ads'}
              purpose={app.purpose}
              badge={statusBadge(config?.configured, config?.enabled, config?.health, config?.authorized)}
            />
            {loadError ? (
              <Alert variant="error"><CircleAlert className="size-4" /><AlertDescription>{loadError}</AlertDescription></Alert>
            ) : null}
            {config ? (
              <div className="contents" inert={loading || !!loadError} aria-busy={loading || undefined}>
                <section className="grid gap-3" aria-label="应用凭据">
                  <h3 className="text-sm font-medium">应用凭据</h3>
                  <div className="grid gap-1.5">
                    <label htmlFor="ads-client-id" className="text-sm font-medium">LWA Client ID</label>
                    <Input id="ads-client-id" name="ads-client-id" autoComplete="off" data-lpignore="true" data-1p-ignore="true"
                      value={clientId} disabled={busy !== null} placeholder="输入 Ads LWA Client ID"
                      onChange={(e: React.ChangeEvent<HTMLInputElement>) => { setClientId(e.target.value); secretReveal.clear(); setVerifyResult(null); }} />
                  </div>
                  <div className="grid gap-1.5">
                    <label htmlFor="ads-client-secret" className="text-sm font-medium">LWA Client Secret</label>
                    <IntegrationSecretInput id="ads-client-secret" label="Client Secret" value={clientSecret}
                      saved={!needsClientSecret} revealed={secretReveal.revealed} revealBusy={secretReveal.busy}
                      required={needsClientSecret} disabled={busy !== null}
                      placeholder={needsClientSecret ? '输入 Ads LWA Client Secret' : '已保存，留空保留'}
                      onToggleReveal={secretReveal.toggle} onClearReveal={secretReveal.clear}
                      onChange={(value) => { setClientSecret(value); setVerifyResult(null); }} />
                  </div>
                  <div className="grid gap-1.5">
                    <label htmlFor="ads-region" className="text-sm font-medium">区域</label>
                    <Select value={region} disabled={busy !== null} onValueChange={(value: string | null) => {
                      if (value) { setRegion(value as CommerceAmazonRegion); secretReveal.clear(); setVerifyResult(null); }
                    }}>
                      <SelectTrigger id="ads-region"><SelectValue /></SelectTrigger>
                      <SelectContent>{amazonRegionOptions.map((item) => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}</SelectContent>
                    </Select>
                  </div>
                </section>
                <Separator />
                <section className="grid gap-3" aria-label="授权状态">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="flex items-center gap-2 text-sm font-medium"><ShieldCheck className="size-4 text-muted-foreground" /> 授权状态</h3>
                    <Badge variant={config.authorized ? 'success-light' : 'outline'} size="default" radius={undefined} render={undefined} className={undefined}>
                      {config.authorized ? <Check /> : null}{config.authorized ? '已授权' : '未授权'}
                    </Badge>
                  </div>
                  {config.callbackUrl ? (
                    <div className="grid gap-1.5">
                      <label htmlFor="ads-callback-url" className="text-sm font-medium">OAuth 回调地址</label>
                      <InputGroup className="bg-muted">
                        <InputGroupInput id="ads-callback-url" value={config.callbackUrl} readOnly className="font-mono text-xs" />
                        <InputGroupAddon align="inline-end">
                          <InputGroupButton type="button" size="xs" aria-label="复制回调地址" onClick={copyCallback}>
                            {callbackCopied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                            {callbackCopied ? '已复制' : '复制'}
                          </InputGroupButton>
                        </InputGroupAddon>
                      </InputGroup>
                    </div>
                  ) : null}
                  {!config.authorized && <small className="text-muted-foreground">保存应用凭据后，连接并授权广告账户。</small>}
                </section>
                {config.authorized ? (
                  <>
                    <Separator />
                    <section className="grid gap-3" aria-label="广告账户">
                      <div className="flex items-center justify-between gap-2">
                        <h3 className="text-sm font-medium">广告账户</h3>
                        <Button type="button" variant="outline" size="xs" disabled={!ready || configDirty || !config.enabled} onClick={handleVerify}>
                          {busy === 'verify' ? <Spinner className="size-3.5" /> : <RefreshCw className="size-3.5" />} 验证连接
                        </Button>
                      </div>
                      {profiles.length ? (
                        <div className="grid gap-1.5">
                          <label htmlFor="ads-profile" className="text-sm font-medium">默认广告账户</label>
                          <Select value={selectedProfileId} disabled={busy !== null} onValueChange={(value: string | null) => { if (value) setSelectedProfileId(value); }}>
                            <SelectTrigger id="ads-profile"><SelectValue placeholder="选择广告账户" /></SelectTrigger>
                            <SelectContent>{profiles.map((p) => <SelectItem key={p.profileId} value={p.profileId}>{p.accountName} ({p.countryCode} · {p.profileId})</SelectItem>)}</SelectContent>
                          </Select>
                        </div>
                      ) : <small className="text-muted-foreground">验证连接后获取广告账户。</small>}
                      <div className="flex justify-end">
                        <Button type="button" variant="outline" size="xs" disabled={!ready} onClick={handleDisconnect}>
                          <Link2Off className="size-3.5" /> 断开本地授权
                        </Button>
                      </div>
                    </section>
                  </>
                ) : null}
              </div>
            ) : null}

            {verifyResult ? (
              <Alert variant={verifyResult.state === 'verified' ? 'success' : 'error'}>
                {verifyResult.state === 'verified' ? <CircleCheck className="size-4" /> : <CircleAlert className="size-4" />}
                <AlertDescription>{verifyResult.message}</AlertDescription>
              </Alert>
            ) : null}

            {notice ? (
              <Alert variant="success">
                <CircleCheck className="size-4" />
                <AlertDescription>{notice}</AlertDescription>
              </Alert>
            ) : null}

            {error || secretReveal.revealError ? (
              <Alert variant="error">
                <CircleAlert className="size-4" />
                <AlertDescription>{error || secretReveal.revealError}</AlertDescription>
              </Alert>
            ) : null}
          </div>
        </Modal>
      ) : null}
    </>
  );
}

// ============================================================================
// Etsy (OAuth 2.0 PKCE)
// ============================================================================

const etsyScopeLabels: Record<string, string> = {
  address_r: '地址读取',
  address_w: '地址修改',
  email_r: '邮箱读取',
  listings_d: '商品删除',
  listings_r: '商品列表',
  listings_w: '商品修改',
  profile_r: '资料读取',
  profile_w: '资料修改',
  shops_r: '店铺信息',
  shops_w: '店铺修改',
  transactions_r: '订单记录',
  transactions_w: '订单修改',
};

export function EtsySettingsDialog({
  app,
  canManage,
  active,
  initiallyOpen = false,
}: {
  app: IntegrationCardApp;
  canManage: boolean;
  active: boolean;
  initiallyOpen?: boolean;
}) {
  const [open, setOpen] = useState(canManage && initiallyOpen);
  const [loading, setLoading] = useState(false);
  const [loadedScope, setLoadedScope] = useState<string | null>(null);
  const [loadError, setLoadError] = useState('');
  const [config, setConfig] = useState<EtsyConfigurationResponse | null>(null);
  const [keystring, setKeystring] = useState('');
  const [sharedSecret, setSharedSecret] = useState('');
  const [callbackCopied, setCallbackCopied] = useState(false);
  const [selectedShopId, setSelectedShopId] = useState('');
  const [verifyResult, setVerifyResult] = useState<EtsyVerifyResponse | null>(null);
  const [busy, setBusy] = useState<'save' | 'oauth' | 'verify' | 'disconnect' | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const secretReveal = useCredentialReveal('etsy_shared_secret', config?.revision, open && canManage && !loading);
  const configRead = useRef<AbortController | null>(null);
  const dialogReady = loadedScope !== null && loadedScope === secretReveal.accountScope;
  const keystringChanged = keystring.trim() !== (config?.keystring ?? '');
  const needsSharedSecret = !config?.hasSharedSecret || keystringChanged;
  const appCredentialsChanged = keystringChanged || Boolean(sharedSecret.trim());
  const configDirty = !config?.configured || appCredentialsChanged || selectedShopId !== (config?.selectedShopId ?? '');
  const canSave = Boolean(config && !loading && !loadError && busy === null && configDirty && keystring.trim() && (!needsSharedSecret || sharedSecret.trim()));
  const canConnect = Boolean(config?.configured && config.hasSharedSecret && config.enabled && !loading && !loadError && busy === null && !configDirty);
  const grantedCount = config?.grantedScopes?.filter((scope) => config.scopes.includes(scope)).length;

  const loadConfig = (signal: AbortSignal, initial = false) => {
    setLoading(true);
    setLoadError('');
    void commerceIntegrationsApi
      .getEtsy(signal)
      .then((data) => {
        if (signal.aborted) return;
        setConfig(data);
        setKeystring(data.keystring ?? '');
        setSelectedShopId(data.selectedShopId ?? '');
      })
      .catch(() => {
        if (!signal.aborted) setLoadError('暂时无法读取 Etsy 配置。');
      })
      .finally(() => {
        if (!signal.aborted) {
          setLoading(false);
          if (initial) setLoadedScope(secretReveal.accountScope);
        }
      });
  };

  useLayoutEffect(() => {
    if (!open || !canManage || !active) {
      if (open && !active) setOpen(false);
      setLoadedScope(null);
      return undefined;
    }
    const controller = new AbortController();
    configRead.current = controller;
    setConfig(null);
    setBusy(null);
    setError('');
    setNotice('');
    setCallbackCopied(false);
    setVerifyResult(null);
    setSharedSecret('');
    loadConfig(controller.signal, true);
    return () => controller.abort();
  }, [open, canManage, active, secretReveal.accountScope]);

  const shops = verifyResult?.shops?.length ? verifyResult.shops : config?.shops ?? [];

  async function copyCallback() {
    const action = commerceAction(configRead.current, secretReveal.accountScope);
    if (!action || !config?.callbackUrl) return;
    try {
      await navigator.clipboard.writeText(config.callbackUrl);
      if (!action.current()) return;
      setCallbackCopied(true);
      window.setTimeout(() => { if (action.current()) setCallbackCopied(false); }, 2000);
    } catch {
      if (action.current()) setError('无法写入剪贴板，请手动复制。');
    }
  }

  async function handleSave() {
    const action = commerceAction(configRead.current, secretReveal.accountScope);
    if (!action) return;
    if (!keystring.trim()) {
      setError('请填写 Etsy App Keystring (Client ID)。');
      return;
    }
    if (needsSharedSecret && !sharedSecret.trim()) {
      setError('请填写与此 Etsy Keystring 对应的 Shared Secret。');
      return;
    }
    setBusy('save');
    setError('');
    setNotice('');
    try {
      const updated = await commerceIntegrationsApi.saveEtsy({
        keystring: keystring.trim(),
        sharedSecret: sharedSecret.trim() || undefined,
        selectedShopId: selectedShopId.trim() || null,
        revision: config?.revision ?? null,
      });
      if (action.current()) {
        setConfig(updated);
        setSharedSecret('');
        secretReveal.clear();
        setSelectedShopId(updated.selectedShopId ?? '');
      }
      await action.refreshLifecycle();
    } catch (err) {
      const code = (err as ApiContractError)?.code ?? '';
      if (action.current()) setError(commerceErrorMessages[code] ?? '保存 Etsy 配置失败。');
    } finally {
      if (action.current()) setBusy(null);
    }
  }

  async function handleStartOAuth() {
    const action = commerceAction(configRead.current, secretReveal.accountScope);
    if (!action) return;
    setBusy('oauth');
    setError('');
    setNotice('');
    try {
      const res = await commerceIntegrationsApi.startEtsyOAuth();
      if (action.current()) window.location.assign(res.authorizationUrl);
    } catch (err) {
      if (!action.current()) return;
      const code = (err as ApiContractError)?.code ?? '';
      setError(commerceErrorMessages[code] ?? '请先保存 Keystring 后再发起 Etsy PKCE 授权。');
      setBusy(null);
    }
  }

  async function handleVerify() {
    const action = commerceAction(configRead.current, secretReveal.accountScope);
    if (!action) return;
    setBusy('verify');
    setError('');
    setNotice('');
    try {
      const res = await commerceIntegrationsApi.verifyEtsy();
      if (action.current()) {
        setVerifyResult(res);
        loadConfig(action.signal);
      }
      await action.refreshLifecycle();
    } catch (err) {
      const code = (err as ApiContractError)?.code ?? '';
      if (action.current()) setError(commerceErrorMessages[code] ?? '验证 Etsy 店铺失败。');
    } finally {
      if (action.current()) setBusy(null);
    }
  }

  async function handleDisconnect() {
    const action = commerceAction(configRead.current, secretReveal.accountScope);
    if (!action) return;
    setBusy('disconnect');
    setError('');
    setNotice('');
    try {
      const res = await commerceIntegrationsApi.disconnectEtsy();
      if (action.current()) {
        setNotice(res.message);
        setVerifyResult(null);
        setSelectedShopId('');
        loadConfig(action.signal);
      }
      await action.refreshLifecycle();
    } catch {
      if (action.current()) setError('断开本地 Etsy 连接失败。');
    } finally {
      if (action.current()) setBusy(null);
    }
  }

  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={!canManage}
        aria-busy={open && !dialogReady || undefined}
        onClick={() => {
          setLoadedScope(null);
          setOpen(!open);
        }}
      >
        {open && !dialogReady ? <><Spinner className="size-3.5" /> 取消读取</> : '配置'}
      </Button>
      {canManage && open && active && dialogReady ? (
        <Modal
          close={() => setOpen(false)}
          bodyLayout="flush"
          width="wide"
          title={`配置 ${app.name ?? 'Etsy'}`}
          footer={
            <div className={integrationDialogFooter}>
              <span role="status" className="flex items-center gap-1 text-xs text-muted-foreground">
                {loading ? (
                  <><Spinner className="size-3.5" /> 读取配置</>
                ) : config?.configured && !configDirty ? (
                  <><CircleCheck className="size-3.5 text-success-foreground" /> 配置已保存</>
                ) : configDirty && config?.configured ? '有未保存的修改' : '请先保存配置'}
              </span>
              <div className="flex flex-wrap items-center gap-2">
                <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(false)}>
                  关闭
                </Button>
                <Button type="button" variant="outline" size="sm" disabled={!canSave} onClick={handleSave}>
                  {busy === 'save' ? <Spinner className="size-3.5" /> : null}
                  保存配置
                </Button>
                <Button type="button" size="sm" disabled={!canConnect} onClick={handleStartOAuth}>
                  {config?.authorized ? '重新授权' : '连接 Etsy 店铺'}
                  {busy === 'oauth' ? <Spinner className="size-3.5" /> : <ExternalLink className="size-3.5" />}
                </Button>
              </div>
            </div>
          }
        >
          <div className="grid gap-4 px-5 py-4">
            <IntegrationDialogIdentity
              id={app.id}
              name={app.name ?? 'Etsy'}
              purpose={app.purpose}
              badge={statusBadge(config?.configured, config?.enabled, config?.health, config?.authorized)}
            />
            {loadError ? (
              <Alert variant="error">
                <CircleAlert className="size-4" />
                <AlertDescription>{loadError}</AlertDescription>
              </Alert>
            ) : null}
            {config ? (
              <div className="contents" inert={loading || !!loadError} aria-busy={loading || undefined}>
                <section className="grid gap-3" aria-label="应用凭据">
                  <h3 className="text-sm font-medium">应用凭据</h3>
                  <div className="grid gap-1.5">
                    <label htmlFor="etsy-keystring" className="text-sm font-medium">
                      Keystring <span className="text-xs font-normal text-muted-foreground">Client ID</span>
                    </label>
                    <Input
                      id="etsy-keystring"
                      name="etsy-keystring"
                      autoComplete="off"
                      data-lpignore="true"
                      data-1p-ignore="true"
                      value={keystring}
                      disabled={busy !== null}
                      placeholder="输入 Etsy 应用 Keystring"
                      onChange={(e: React.ChangeEvent<HTMLInputElement>) => setKeystring(e.target.value)}
                    />
                  </div>
                  <div className="grid gap-1.5">
                    <label htmlFor="etsy-shared-secret" className="text-sm font-medium">Shared Secret</label>
                    <IntegrationSecretInput
                      id="etsy-shared-secret"
                      label="Shared Secret"
                      value={sharedSecret}
                      saved={Boolean(config.hasSharedSecret)}
                      revealed={secretReveal.revealed}
                      revealBusy={secretReveal.busy}
                      required={needsSharedSecret}
                      disabled={busy !== null}
                      placeholder={needsSharedSecret ? '输入 Etsy 应用 Shared Secret' : '已保存，输入新密钥可替换'}
                      onToggleReveal={secretReveal.toggle}
                      onClearReveal={secretReveal.clear}
                      onChange={setSharedSecret}
                    />
                    {!needsSharedSecret && <small className="text-muted-foreground">留空保留已保存的密钥。</small>}
                  </div>
                </section>
                <Separator />
                <section className="grid gap-3" aria-label="授权权限">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="flex items-center gap-2 text-sm font-medium"><ShieldCheck className="size-4 text-muted-foreground" /> 授权权限</h3>
                    <Badge variant="secondary" size="default" radius={undefined} render={undefined} className={undefined}>申请 · {config.scopes.length} 项</Badge>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {config.scopes.map((scope) => {
                      const granted = config.authorized && config.grantedScopes?.includes(scope);
                      return (
                        <Badge key={scope} variant={granted ? 'success-light' : 'outline'} size="xl" radius={undefined} render={undefined} className={undefined}>
                          {granted ? <Check aria-label="已授权" /> : null}
                          {etsyScopeLabels[scope] ?? scope}
                          {etsyScopeLabels[scope] && <code className="text-xs text-muted-foreground">{scope}</code>}
                        </Badge>
                      );
                    })}
                  </div>
                  <small className="text-muted-foreground">
                    {!config.authorized
                      ? '连接店铺时将申请全部权限。'
                      : grantedCount == null
                        ? '现有令牌权限未确认，可重新授权后检查。'
                        : grantedCount === config.scopes.length
                          ? '全部权限已授权。'
                          : `已授予 ${grantedCount}/${config.scopes.length} 项，请重新授权补齐。`}
                  </small>
                  <div className="grid gap-1.5">
                    <label htmlFor="etsy-callback-url" className="text-sm font-medium">OAuth 回调地址</label>
                    <InputGroup className="bg-muted">
                      <InputGroupInput id="etsy-callback-url" value={config.callbackUrl} readOnly className="font-mono text-xs" />
                      <InputGroupAddon align="inline-end">
                        <InputGroupButton type="button" size="xs" aria-label="复制回调地址" onClick={copyCallback}>
                          {callbackCopied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                          {callbackCopied ? '已复制' : '复制'}
                        </InputGroupButton>
                      </InputGroupAddon>
                    </InputGroup>
                  </div>
                </section>
              </div>
            ) : null}

            {config?.authorized ? (
              <Frame inert={loading || !!loadError}>
                <FrameHeader>
                  <FrameTitle>已授权店铺</FrameTitle>
                </FrameHeader>
                <FramePanel className="grid gap-3">
                  {shops.length > 0 ? (
                    <div className="grid gap-1.5">
                      <label htmlFor="etsy-shop" className="text-sm font-medium">
                        选定 Etsy 店铺
                      </label>
                      <Select
                        value={selectedShopId}
                        disabled={busy !== null}
                        onValueChange={(value: string | null) => {
                          if (value) setSelectedShopId(value);
                        }}
                      >
                        <SelectTrigger id="etsy-shop">
                          <SelectValue placeholder="选择一个店铺">
                            {(() => {
                              const found = shops.find((s) => s.shopId === selectedShopId);
                              return found
                                ? `${found.shopName} (${found.shopId}${found.currencyCode ? ` · ${found.currencyCode}` : ''})`
                                : selectedShopId || undefined;
                            })()}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectContent>
                          {shops.map((s) => (
                            <SelectItem key={s.shopId} value={s.shopId}>
                              {s.shopName} ({s.shopId}{s.currencyCode ? ` · ${s.currencyCode}` : ''})
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  ) : (
                    <small className="text-muted-foreground">暂无店铺列表，请点击「验证与识别店铺」。</small>
                  )}

                  <div className="flex items-center justify-between gap-2">
                    <Badge variant="outline">
                      {config.tokenExpiresAt ? '令牌已保存（支持自动续期）' : '已授权'}
                    </Badge>
                    <div className="flex flex-wrap items-center gap-2">
                      <Button type="button" variant="outline" size="xs" disabled={busy !== null || appCredentialsChanged} onClick={handleVerify}>
                        {busy === 'verify' ? <Spinner className="size-3.5" /> : <RefreshCw className="size-3.5" />}
                        验证与识别店铺
                      </Button>
                      <Button type="button" variant="outline" size="xs" disabled={busy !== null} onClick={handleDisconnect}>
                        <Link2Off className="size-3.5" />
                        断开本地连接
                      </Button>
                    </div>
                  </div>
                </FramePanel>
              </Frame>
            ) : null}

            {verifyResult ? (
              <Alert variant={verifyResult.state === 'verified' ? 'success' : 'error'}>
                {verifyResult.state === 'verified' ? <CircleCheck className="size-4" /> : <CircleAlert className="size-4" />}
                <AlertDescription>
                  {verifyResult.message}
                  {verifyResult.refreshed ? '（已自动续期 OAuth 令牌）' : ''}
                </AlertDescription>
              </Alert>
            ) : null}

            {notice ? (
              <Alert variant="success">
                <CircleCheck className="size-4" />
                <AlertDescription>{notice}</AlertDescription>
              </Alert>
            ) : null}

            {error || secretReveal.revealError ? (
              <Alert variant="error">
                <CircleAlert className="size-4" />
                <AlertDescription>{error || secretReveal.revealError}</AlertDescription>
              </Alert>
            ) : null}
          </div>
        </Modal>
      ) : null}
    </>
  );
}

// ============================================================================
// Medusa v2 Admin
// ============================================================================

export function MedusaSettingsDialog({
  app,
  canManage,
  initiallyOpen = false,
}: {
  app: IntegrationCardApp;
  canManage: boolean;
  initiallyOpen?: boolean;
}) {
  const [open, setOpen] = useState(canManage && initiallyOpen);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [config, setConfig] = useState<MedusaConfigurationResponse | null>(null);
  const [baseUrl, setBaseUrl] = useState('');
  const [secretKey, setSecretKey] = useState('');
  const [selectedStoreId, setSelectedStoreId] = useState('');
  const [testResult, setTestResult] = useState<MedusaTestResponse | null>(null);
  const [busy, setBusy] = useState<'test' | 'save' | null>(null);
  const [error, setError] = useState('');
  const [savedNotice, setSavedNotice] = useState(false);

  const keyReveal = useCredentialReveal('medusa_secret_api_key', config?.revision, open && canManage && !loading);

  useEffect(() => {
    if (!open || !canManage) {
      setLoading(true);
      return undefined;
    }
    const controller = new AbortController();
    setLoading(true);
    setLoadError('');
    setError('');
    setTestResult(null);
    setSavedNotice(false);
    setSecretKey('');
    keyReveal.clear();
    void commerceIntegrationsApi
      .getMedusa(controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        setConfig(data);
        setBaseUrl(data.baseUrl ?? '');
        setSelectedStoreId(data.selectedStoreId ?? '');
      })
      .catch(() => {
        if (!controller.signal.aborted) setLoadError('暂时无法读取 Medusa 配置。');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [open, canManage, keyReveal.accountScope]);

  const stores = testResult?.stores?.length ? testResult.stores : config?.stores ?? [];

  async function handleTest() {
    if (!baseUrl.trim()) {
      setError('请填写受控的 Medusa HTTPS 服务根地址。');
      return;
    }
    setBusy('test');
    setError('');
    setSavedNotice(false);
    setTestResult(null);
    try {
      const res = await commerceIntegrationsApi.testMedusa({
        baseUrl: baseUrl.trim(),
        secretApiKey: secretKey.trim() || undefined,
      });
      setTestResult(res);
      if (res.stores.length && !selectedStoreId) {
        setSelectedStoreId(res.stores[0].id);
      }
    } catch (err) {
      const code = (err as ApiContractError)?.code ?? '';
      setError(commerceErrorMessages[code] ?? 'Medusa 只读验证失败。');
    } finally {
      setBusy(null);
    }
  }

  async function handleSave() {
    if (!baseUrl.trim()) {
      setError('请填写 Medusa HTTPS 服务根地址。');
      return;
    }
    if (!config?.configured && !secretKey.trim()) {
      setError('首次配置请填写 Medusa v2 Admin Secret API Key。');
      return;
    }
    setBusy('save');
    setError('');
    setSavedNotice(false);
    try {
      const updated = await commerceIntegrationsApi.saveMedusa({
        baseUrl: baseUrl.trim(),
        secretApiKey: secretKey.trim() || undefined,
        selectedStoreId: selectedStoreId.trim() || null,
        revision: config?.revision ?? null,
      });
      setConfig(updated);
      setBaseUrl(updated.baseUrl ?? baseUrl.trim());
      setSelectedStoreId(updated.selectedStoreId ?? '');
      setSecretKey('');
      keyReveal.clear();
      setSavedNotice(true);
      await refreshIntegrationAfterWrite('lifecycle');
    } catch (err) {
      const code = (err as ApiContractError)?.code ?? '';
      setError(commerceErrorMessages[code] ?? '保存 Medusa 配置失败。');
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <Button type="button" variant="outline" size="sm" disabled={!canManage} onClick={() => setOpen(true)}>
        配置
      </Button>
      {canManage && open ? (
        <Modal
          close={() => {
            keyReveal.clear();
            setOpen(false);
          }}
          bodyLayout="flush"
          width="wide"
          title={`配置 ${app.name ?? 'Medusa'}`}
          footer={
            <div className={integrationDialogFooter}>
              <Button type="button" variant="outline" size="sm" disabled={loading || busy !== null} onClick={handleTest}>
                {busy === 'test' ? <Spinner className="mr-1.5 size-3.5" /> : null}
                只读验证连接
              </Button>
              <div className="flex items-center gap-2">
                <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(false)}>
                  关闭
                </Button>
                <Button type="button" size="sm" disabled={loading || busy !== null} onClick={handleSave}>
                  {busy === 'save' ? <Spinner className="mr-1.5 size-3.5" /> : null}
                  保存配置
                </Button>
              </div>
            </div>
          }
        >
          <div className="grid gap-4 px-5 py-4">
            <IntegrationDialogIdentity
              id={app.id}
              name={app.name ?? 'Medusa'}
              purpose={app.purpose}
              badge={statusBadge(config?.configured, config?.enabled, config?.health)}
            />
            <Frame>
              <FrameHeader>
                <FrameTitle>连接配置</FrameTitle>
              </FrameHeader>
              <FramePanel className="grid gap-4" aria-busy={loading || undefined} aria-label={loading ? '正在读取配置' : undefined}>
                {loadError && !loading ? (
                  <Alert variant="error">
                    <CircleAlert className="size-4" />
                    <AlertDescription>{loadError}</AlertDescription>
                  </Alert>
                ) : (
                  <>
                    <div className="grid gap-1.5">
                      <label htmlFor="medusa-url" className="text-sm font-medium">
                      Medusa 服务地址（仅受控 HTTPS）
                    </label>
                    {loading ? <Skeleton className="h-8 w-full" /> : (
                      <Input
                        id="medusa-url"
                        name="medusa-url"
                        autoComplete="off"
                        data-lpignore="true"
                        data-1p-ignore="true"
                        value={baseUrl}
                        placeholder="https://admin.example.com"
                        onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
                          setBaseUrl(e.target.value);
                          setTestResult(null);
                        }}
                      />
                    )}
                    <small className="text-muted-foreground">
                      仅接受公网 HTTPS 域名，禁止内网/回环/元数据地址与自动跳转。
                    </small>
                  </div>

                  <div className="grid gap-1.5">
                    <label htmlFor="medusa-secret" className="text-sm font-medium">
                      v2 Admin Secret API Key
                    </label>
                    {loading ? <Skeleton className="h-8 w-full" /> : (
                      <IntegrationSecretInput
                        id="medusa-secret"
                        label="Secret API Key"
                        value={secretKey}
                        saved={Boolean(config?.hasSecretApiKey)}
                        revealed={keyReveal.revealed}
                        revealBusy={keyReveal.busy}
                        placeholder={
                          config?.hasSecretApiKey
                            ? `已保存 (${config.secretKeyMasked ?? '••••'})，留空保留旧值`
                            : 'sk_...'
                        }
                        onToggleReveal={keyReveal.toggle}
                        onClearReveal={keyReveal.clear}
                        onChange={(value) => {
                          setSecretKey(value);
                          setTestResult(null);
                        }}
                      />
                    )}
                    <small className="text-muted-foreground">
                      请使用 Admin Secret API Key（如 sk_...），不要使用 Storefront Publishable Key。
                    </small>
                  </div>

                  {!loading && stores.length > 0 ? (
                    <div className="grid gap-1.5">
                      <label htmlFor="medusa-store" className="text-sm font-medium">
                        默认 Store
                      </label>
                      <Select
                        value={selectedStoreId}
                        onValueChange={(value: string | null) => {
                          if (value) setSelectedStoreId(value);
                        }}
                      >
                        <SelectTrigger id="medusa-store">
                          <SelectValue placeholder="选择一个 Store">
                            {(() => {
                              const found = stores.find((s) => s.id === selectedStoreId);
                              return found ? `${found.name} (${found.id})` : selectedStoreId || undefined;
                            })()}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectContent>
                          {stores.map((s) => (
                            <SelectItem key={s.id} value={s.id}>
                              {s.name} ({s.id})
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  ) : null}

                  {!loading && testResult ? (
                    <Alert variant={testResult.state === 'verified' ? 'success' : 'error'}>
                      {testResult.state === 'verified' ? <CircleCheck className="size-4" /> : <CircleAlert className="size-4" />}
                      <AlertDescription>{testResult.message}</AlertDescription>
                    </Alert>
                  ) : null}

                  {!loading && savedNotice ? (
                    <Alert variant="success">
                      <CircleCheck className="size-4" />
                      <AlertDescription>Medusa 配置已保存并验通。</AlertDescription>
                    </Alert>
                  ) : null}

                  {!loading && (error || keyReveal.revealError) ? (
                    <Alert variant="error">
                      <CircleAlert className="size-4" />
                      <AlertDescription>{error || keyReveal.revealError}</AlertDescription>
                    </Alert>
                  ) : null}
                </>
              )}
            </FramePanel>
          </Frame>
          </div>
        </Modal>
      ) : null}
    </>
  );
}
