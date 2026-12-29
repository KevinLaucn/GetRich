import { useLayoutEffect, useRef, useState } from 'react';
import { Check, CircleAlert, CircleCheck, Copy, ExternalLink, Link2Off, RefreshCw } from 'lucide-react';
import { Modal } from '@/components/common/Modal';
import { WorkspaceInput } from '@/components/common/WorkspaceField';
import { notify } from '@/components/common/notifications';
import { Alert, AlertDescription } from '@/components/reui/alert';
import { Badge } from '@/components/reui/badge';
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { DialogFooter } from '@/components/ui/dialog';
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group';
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
  IntegrationPermissions,
  IntegrationSecretInput,
  integrationDialogFooter,
  integrationInputGroup,
  integrationSelectTrigger,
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

  const configRead = useRef<AbortController | null>(null);
  const secretReveal = useCredentialReveal('amazon_sp_client_secret', config?.revision, open && canManage && !loading);
  const dialogReady = loadedScope !== null && loadedScope === secretReveal.accountScope;
  const tokenReveal = useCredentialReveal('amazon_sp_refresh_token', config?.revision, open && canManage && !loading && selectedAuthorization?.region === region && config?.clientId === clientId, authorizationId || undefined);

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
    setLoading(true);
    setLoadError('');
    setError('');
    setTestResult(null);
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
  const authorizationOptions = [
    ...(config?.authorizations ?? []).map(({ id, name, region }) => ({
      value: id,
      label: `${name} · ${region.toUpperCase()}${id === config?.defaultAuthorizationId ? '（默认）' : ''}`,
    })),
    { value: 'new', label: '新增卖家授权' },
  ];
  const marketplaceOptions = participatingMarketplaces.map(({ marketplaceId, name }) => ({
    value: marketplaceId,
    label: name,
  }));
  const authorizationBadge = testResult
    ? testResult.state === 'verified' ? '验证通过' : '验证未通过'
    : selectedAuthorization && !needsRefreshToken && !clientSecret.trim() && !refreshToken.trim()
      ? statusBadge(true, config?.enabled, selectedAuthorization.health)
      : '未验证';

  function close() {
    secretReveal.clear();
    tokenReveal.clear();
    setOpen(false);
  }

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
    tokenReveal.clear();
  }

  async function handleTest() {
    const action = commerceAction(configRead.current, secretReveal.accountScope);
    if (!action) return;
    setBusy('test');
    setError('');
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
      if (!action.current()) return;
      setTestResult(res);
      if (!res.marketplaces.some((mp) => mp.isParticipating && mp.marketplaceId === selectedMarketplaceId)) {
        setSelectedMarketplaceId(res.marketplaces.find((mp) => mp.isParticipating)?.marketplaceId ?? '');
      }
    } catch (err) {
      const code = (err as ApiContractError)?.code ?? '';
      if (action.current()) setError(commerceErrorMessages[code] ?? 'SP-API 只读验证失败。');
    } finally {
      if (action.current()) setBusy(null);
    }
  }

  async function handleSave() {
    const action = commerceAction(configRead.current, secretReveal.accountScope);
    if (!action) return;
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
        selectedMarketplaceId: participatingMarketplaces.find((mp) => mp.marketplaceId === selectedMarketplaceId)?.marketplaceId,
        revision: config?.revision ?? null,
      });
      if (action.current()) {
        setConfig(updated);
        const selected = updated.authorizations.find((a) => a.id === authorizationId)
          ?? updated.authorizations[updated.authorizations.length - 1];
        setAuthorizationId(selected?.id ?? '');
        setAuthorizationName(selected?.name ?? '');
        setSellerId(selected?.sellerId ?? '');
        setMakeDefault(selected?.id === updated.defaultAuthorizationId);
        setClientSecret('');
        setRefreshToken('');
        setTestResult(null);
        secretReveal.clear();
        tokenReveal.clear();
        setSelectedMarketplaceId(selected?.selectedMarketplaceId ?? '');
        notify.success({ title: 'Amazon SP-API 配置已保存。', scopeKey: secretReveal.accountScope });
      }
      await action.refreshLifecycle();
    } catch (err) {
      const code = (err as ApiContractError)?.code ?? '';
      if (action.current()) setError(commerceErrorMessages[code] ?? '保存配置失败，请检查凭据与区域设置。');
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
          close={close}
          bodyLayout="flush"
          width="wide"
          title={
            <IntegrationDialogIdentity
              id={app.id}
              name={app.name ?? 'Amazon SP-API'}
              badge={config && !loadError ? statusBadge(config.configured, config.enabled, config.health) : undefined}
              connected={config?.configured && config.enabled && config.health === 'healthy'}
            />
          }
          footer={
            <DialogFooter className={integrationDialogFooter}>
              <Button type="button" size="sm" variant="outline" disabled={!canSubmit} onClick={handleTest}>
                {busy === 'test' ? <Spinner className="size-3.5" /> : <RefreshCw className="size-3.5" />}
                验证连接
              </Button>
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <Button type="button" variant="ghost" size="sm" onClick={close}>关闭</Button>
                <Button type="button" size="sm" disabled={!canSubmit || !authorizationName.trim()} onClick={handleSave}>
                  {busy === 'save' ? <Spinner className="size-3.5" /> : null}
                  保存配置
                </Button>
              </div>
            </DialogFooter>
          }
        >
          <div className="integration-form">
            {loadError ? (
              <Alert variant="destructive"><CircleAlert className="size-4" /><AlertDescription>{loadError}</AlertDescription></Alert>
            ) : config ? (
              <>
                <Frame spacing="sm" className="min-w-0">
                  <FrameHeader>
                    <FrameTitle>连接配置</FrameTitle>
                  </FrameHeader>
                  <FramePanel className="grid min-w-0 gap-3">
                    <div className="integration-form-row">
                      <label htmlFor="sp-client-id">LWA Client ID</label>
                      <WorkspaceInput
                        appearance="surface" className="h-8 px-2.5"
                        id="sp-client-id" name="sp-client-id" autoComplete="off" data-lpignore="true" data-1p-ignore="true"
                        value={clientId} disabled={busy !== null} placeholder="输入 LWA Client ID"
                        onChange={(e) => {
                          setClientId(e.target.value);
                          setTestResult(null);
                          secretReveal.clear();
                          tokenReveal.clear();
                        }}
                      />
                    </div>
                    <div className="integration-form-row">
                      <label htmlFor="sp-client-secret">LWA Client Secret</label>
                      <IntegrationSecretInput
                        appearance="surface" id="sp-client-secret" label="Client Secret" value={clientSecret}
                        saved={!needsClientSecret} revealed={secretReveal.revealed} revealBusy={secretReveal.busy}
                        required={needsClientSecret} disabled={busy !== null}
                        placeholder={needsClientSecret ? '输入 LWA Client Secret' : '已保存，留空保留'}
                        onToggleReveal={secretReveal.toggle} onClearReveal={secretReveal.clear}
                        onChange={(value) => { setClientSecret(value); setTestResult(null); }}
                      />
                    </div>
                  </FramePanel>
                </Frame>
                <Frame spacing="sm" className="min-w-0">
                  <FrameHeader className="flex-row flex-wrap items-center justify-between gap-2">
                    <FrameTitle>卖家授权</FrameTitle>
                    <Badge variant="outline">{authorizationBadge}</Badge>
                  </FrameHeader>
                  <FramePanel className="grid min-w-0 gap-3">
                    {config.authorizations.length > 0 ? (
                      <div className="integration-form-row">
                        <label htmlFor="sp-authorization">授权记录</label>
                        <Select
                          items={authorizationOptions} value={authorizationId || 'new'} disabled={busy !== null}
                          onValueChange={(value: string | null) => { if (value) selectAuthorization(value); }}
                        >
                          <SelectTrigger id="sp-authorization" className={integrationSelectTrigger}>
                            <SelectValue className="min-w-0 truncate" />
                          </SelectTrigger>
                          <SelectContent>
                            {authorizationOptions.map(({ value, label }) => (
                              <SelectItem key={value} value={value}>{label}</SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                    ) : null}
                    <div className="integration-form-row">
                      <label htmlFor="sp-authorization-name">授权名称</label>
                      <WorkspaceInput
                        appearance="surface" className="h-8 px-2.5" id="sp-authorization-name"
                        value={authorizationName} disabled={busy !== null} placeholder="例如：北美、日本"
                        onChange={(e) => setAuthorizationName(e.target.value)}
                      />
                    </div>
                    <div className="integration-form-row">
                      <label htmlFor="sp-region">区域</label>
                      <Select
                        items={amazonRegionOptions} value={region} disabled={busy !== null}
                        onValueChange={(value: string | null) => {
                          if (!value) return;
                          setRegion(value as CommerceAmazonRegion);
                          setSelectedMarketplaceId('');
                          tokenReveal.clear();
                          setTestResult(null);
                        }}
                      >
                        <SelectTrigger id="sp-region" className={integrationSelectTrigger}>
                          <SelectValue className="min-w-0 truncate" />
                        </SelectTrigger>
                        <SelectContent>
                          {amazonRegionOptions.map(({ value, label }) => (
                            <SelectItem key={value} value={value}>{label}</SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="integration-form-row">
                      <label htmlFor="sp-seller">Seller ID <span className="text-xs font-normal text-muted-foreground">可选</span></label>
                      <WorkspaceInput
                        appearance="surface" className="h-8 px-2.5" id="sp-seller"
                        value={sellerId} disabled={busy !== null} onChange={(e) => setSellerId(e.target.value)}
                      />
                    </div>
                    <div className="integration-form-row">
                      <label htmlFor="sp-refresh-token">Refresh Token</label>
                      <IntegrationSecretInput
                        appearance="surface" id="sp-refresh-token" label="Refresh Token" value={refreshToken}
                        saved={!needsRefreshToken} revealed={tokenReveal.revealed} revealBusy={tokenReveal.busy}
                        required={needsRefreshToken} disabled={busy !== null}
                        placeholder={needsRefreshToken ? '输入卖家自授权令牌' : '已保存，留空保留'}
                        onToggleReveal={tokenReveal.toggle} onClearReveal={tokenReveal.clear}
                        onChange={(value) => { setRefreshToken(value); setTestResult(null); }}
                      />
                      {needsRefreshToken && <small className="text-muted-foreground">在 Seller Central 完成私有应用自授权后填入。</small>}
                    </div>
                    <label className="flex min-w-0 items-center justify-between gap-3 text-sm">
                      设为默认授权
                      <Checkbox
                        checked={makeDefault}
                        disabled={busy !== null || authorizationId === config.defaultAuthorizationId || !config.configured}
                        onCheckedChange={(value: boolean) => setMakeDefault(value === true)}
                      />
                    </label>
                  </FramePanel>
                </Frame>
                <Frame spacing="sm" className="min-w-0">
                  <FrameHeader className="flex-row flex-wrap items-center justify-between gap-2">
                    <FrameTitle>已参与站点</FrameTitle>
                    <Badge variant="secondary">{participatingMarketplaces.length} 个</Badge>
                  </FrameHeader>
                  <FramePanel className="grid min-w-0 gap-3">
                    {participatingMarketplaces.length > 0 ? (
                      <>
                        <div className="flex min-w-0 flex-wrap gap-2">
                          {participatingMarketplaces.map((mp) => (
                            <Badge key={mp.marketplaceId} variant="success-light">
                              <Check />{mp.name} · {mp.countryCode}
                            </Badge>
                          ))}
                        </div>
                        <div className="integration-form-row">
                          <label htmlFor="sp-marketplace">默认站点</label>
                          <Select
                            items={marketplaceOptions} value={selectedMarketplaceId || null} disabled={busy !== null}
                            onValueChange={(value: string | null) => { if (value) setSelectedMarketplaceId(value); }}
                          >
                            <SelectTrigger id="sp-marketplace" className={integrationSelectTrigger}>
                              <SelectValue className="min-w-0 truncate" placeholder="选择卖家站点" />
                            </SelectTrigger>
                            <SelectContent>
                              {participatingMarketplaces.map((mp) => (
                                <SelectItem key={mp.marketplaceId} value={mp.marketplaceId}>
                                  {mp.name} ({mp.countryCode} · {mp.marketplaceId})
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                      </>
                    ) : <small className="text-muted-foreground">验证连接后显示 Amazon 返回的实际站点。</small>}
                  </FramePanel>
                </Frame>
                  {secretReveal.revealError || tokenReveal.revealError ? (
                    <Alert variant="destructive">
                      <CircleAlert className="size-4" />
                      <AlertDescription>{secretReveal.revealError || tokenReveal.revealError}</AlertDescription>
                    </Alert>
                  ) : null}

                  {testResult ? (
                    <Alert variant={testResult.state === 'verified' ? 'success' : 'destructive'}>
                      {testResult.state === 'verified' ? <CircleCheck className="size-4" /> : <CircleAlert className="size-4" />}
                      <AlertDescription>{testResult.message}</AlertDescription>
                    </Alert>
                  ) : null}


                  {error ? (
                    <Alert variant="destructive">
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

  const scopeChanged = clientId.trim() !== (config?.clientId ?? '') || region !== config?.region;
  const authorized = Boolean(config?.authorized && !scopeChanged);
  // Verification persists the list. Read it with the selected ID from the same revision.
  const profiles = config?.profiles ?? [];
  const profileOptions = profiles.map(({ profileId, accountName, countryCode }) => ({
    value: profileId,
    label: `${accountName} (${countryCode} · ${profileId})`,
  }));
  const needsClientSecret = !config?.hasClientSecret || scopeChanged;
  const configDirty = scopeChanged || Boolean(clientSecret.trim()) || selectedProfileId !== (config?.selectedProfileId ?? '');
  const ready = Boolean(config && !loading && !loadError && busy === null);
  const canSave = ready && Boolean(clientId.trim() && (!needsClientSecret || clientSecret.trim()));
  const canConnect = ready && Boolean(config?.configured && config.enabled && !configDirty);

  function updateScope(nextClientId: string, nextRegion: CommerceAmazonRegion) {
    setClientId(nextClientId);
    setRegion(nextRegion);
    if (clientId.trim() === nextClientId.trim() && region === nextRegion) return;
    const original = nextClientId.trim() === config?.clientId && nextRegion === config?.region;
    setSelectedProfileId(original ? config.selectedProfileId ?? '' : '');
    if (config?.configured) setClientSecret('');
    secretReveal.clear();
    setVerifyResult(null);
    setNotice('');
    setError('');
  }

  function close() {
    secretReveal.clear();
    setOpen(false);
  }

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
    if (needsClientSecret && !clientSecret.trim()) {
      setError('请填写与此 Client ID 和区域对应的 LWA Client Secret。');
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
        selectedProfileId: scopeChanged ? null : selectedProfileId.trim() || null,
        revision: config?.revision ?? null,
      });
      if (action.current()) {
        setConfig(updated);
        setSelectedProfileId(updated.selectedProfileId ?? '');
        setVerifyResult(null);
        setClientSecret('');
        secretReveal.clear();
        notify.success({ title: 'Amazon Ads 应用配置已保存。' });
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
          close={close}
          bodyLayout="flush"
          width="wide"
          title={
            <IntegrationDialogIdentity
              id={app.id}
              name={app.name ?? 'Amazon Ads'}
              badge={config && !loadError ? statusBadge(config.configured, config.enabled, config.health, authorized) : undefined}
              connected={config?.configured && config.enabled && authorized && config.health === 'healthy'}
            />
          }
          footer={
            <DialogFooter className={integrationDialogFooter}>
              <span role="status" className="flex items-center gap-1 text-xs text-muted-foreground">
                {loading ? <><Spinner className="size-3.5" /> 读取配置</> : loadError ? '读取失败' : config?.configured && !configDirty
                  ? <><CircleCheck className="size-3.5 text-success-foreground" /> 配置已保存</>
                  : config?.configured ? '有未保存的修改' : '请先保存配置'}
              </span>
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <Button type="button" variant="ghost" size="sm" onClick={close}>关闭</Button>
                <Button type="button" variant="outline" size="sm" disabled={!canSave} onClick={handleSave}>
                  {busy === 'save' ? <Spinner className="size-3.5" /> : null} 保存配置
                </Button>
                <Button type="button" size="sm" disabled={!canConnect} onClick={handleStartOAuth}>
                  {authorized ? '重新授权' : '连接 Amazon Ads'}
                  {busy === 'oauth' ? <Spinner className="size-3.5" /> : <ExternalLink className="size-3.5" />}
                </Button>
              </div>
            </DialogFooter>
          }
        >
          <div className="integration-form">
            {loadError ? (
              <Alert variant="destructive"><CircleAlert className="size-4" /><AlertDescription>{loadError}</AlertDescription></Alert>
            ) : null}
            {config ? (
              <div className="contents" inert={loading || !!loadError} aria-busy={loading || undefined}>
                <Frame spacing="sm" className="min-w-0">
                  <FrameHeader>
                    <FrameTitle>连接配置</FrameTitle>
                  </FrameHeader>
                  <FramePanel className="grid min-w-0 gap-3">
                    <div className="integration-form-row">
                      <label htmlFor="ads-client-id">LWA Client ID</label>
                      <WorkspaceInput
                        appearance="surface" className="h-8 px-2.5"
                        id="ads-client-id" name="ads-client-id" autoComplete="off" data-lpignore="true" data-1p-ignore="true"
                        value={clientId} disabled={busy !== null} placeholder="输入 Ads LWA Client ID"
                        onChange={(e) => updateScope(e.target.value, region)}
                      />
                    </div>
                    <div className="integration-form-row">
                      <label htmlFor="ads-client-secret">LWA Client Secret</label>
                      <IntegrationSecretInput
                        appearance="surface" id="ads-client-secret" label="Client Secret" value={clientSecret}
                        saved={!needsClientSecret} revealed={secretReveal.revealed} revealBusy={secretReveal.busy}
                        required={needsClientSecret} disabled={busy !== null}
                        placeholder={needsClientSecret ? '输入 Ads LWA Client Secret' : '已保存，留空保留'}
                        onToggleReveal={secretReveal.toggle} onClearReveal={secretReveal.clear}
                        onChange={(value) => { setClientSecret(value); setVerifyResult(null); }}
                      />
                    </div>
                    <div className="integration-form-row">
                      <label htmlFor="ads-region">区域</label>
                      <Select
                        items={amazonRegionOptions} value={region} disabled={busy !== null}
                        onValueChange={(value: string | null) => {
                          if (value) updateScope(clientId, value as CommerceAmazonRegion);
                        }}
                      >
                        <SelectTrigger id="ads-region" className={integrationSelectTrigger}>
                          <SelectValue className="min-w-0 truncate" />
                        </SelectTrigger>
                        <SelectContent>
                          {amazonRegionOptions.map(({ value, label }) => (
                            <SelectItem key={value} value={value}>{label}</SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  </FramePanel>
                </Frame>
                <Frame spacing="sm" className="min-w-0">
                  <FrameHeader className="flex-row flex-wrap items-center justify-between gap-2">
                    <FrameTitle>授权状态</FrameTitle>
                    <Badge variant={authorized ? 'success-light' : 'outline'}>
                      {authorized ? <Check /> : null}{authorized ? '已授权' : '未授权'}
                    </Badge>
                  </FrameHeader>
                  {config.callbackUrl || !authorized ? (
                    <FramePanel className="grid min-w-0 gap-3">
                      {config.callbackUrl ? (
                        <div className="integration-form-row">
                          <label htmlFor="ads-callback-url">OAuth 回调地址</label>
                          <InputGroup className={integrationInputGroup}>
                            <InputGroupInput
                              id="ads-callback-url" value={config.callbackUrl} title={config.callbackUrl}
                              readOnly className="min-w-0 text-(length:--font-size-ui)"
                            />
                            <InputGroupAddon align="inline-end">
                              <InputGroupButton
                                type="button" size="icon-xs" aria-label="复制回调地址"
                                title={callbackCopied ? '已复制' : '复制回调地址'} onClick={copyCallback}
                              >
                                {callbackCopied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                              </InputGroupButton>
                            </InputGroupAddon>
                          </InputGroup>
                        </div>
                      ) : null}
                      {!authorized && (
                        <small className="text-muted-foreground">
                          {config.authorized ? '更换 Client ID 或区域后需重新授权广告账户。' : '保存应用凭据后，连接并授权广告账户。'}
                        </small>
                      )}
                    </FramePanel>
                  ) : null}
                </Frame>
                {authorized ? (
                  <Frame spacing="sm" className="min-w-0">
                    <FrameHeader className="flex-row flex-wrap items-center justify-between gap-2">
                      <FrameTitle>广告账户</FrameTitle>
                      <Button type="button" variant="outline" size="xs" disabled={!ready || configDirty || !config.enabled} onClick={handleVerify}>
                        {busy === 'verify' ? <Spinner className="size-3.5" /> : <RefreshCw className="size-3.5" />} 验证连接
                      </Button>
                    </FrameHeader>
                    <FramePanel className="grid min-w-0 gap-3">
                      {profiles.length ? (
                        <div className="integration-form-row">
                          <label htmlFor="ads-profile">默认广告账户</label>
                          <Select
                            items={profileOptions} value={selectedProfileId || null} disabled={busy !== null}
                            onValueChange={(value: string | null) => { if (value) setSelectedProfileId(value); }}
                          >
                            <SelectTrigger id="ads-profile" className={integrationSelectTrigger}>
                              <SelectValue className="min-w-0 truncate" placeholder="选择广告账户" />
                            </SelectTrigger>
                            <SelectContent>
                              {profileOptions.map(({ value, label }) => (
                                <SelectItem key={value} value={value}>{label}</SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                      ) : <small className="text-muted-foreground">验证连接后获取广告账户。</small>}
                      <div className="flex justify-end">
                        <Button type="button" variant="outline" size="xs" disabled={!ready} onClick={handleDisconnect}>
                          {busy === 'disconnect' ? <Spinner className="size-3.5" /> : <Link2Off className="size-3.5" />}
                          断开本地授权
                        </Button>
                      </div>
                    </FramePanel>
                  </Frame>
                ) : null}
              </div>
            ) : null}

            {verifyResult ? (
              <Alert variant={verifyResult.state === 'verified' ? 'success' : 'destructive'}>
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
              <Alert variant="destructive">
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
  const authorized = Boolean(config?.authorized && !keystringChanged);
  const needsSharedSecret = !config?.hasSharedSecret || keystringChanged;
  const appCredentialsChanged = keystringChanged || Boolean(sharedSecret.trim());
  const configDirty = !config?.configured || appCredentialsChanged || selectedShopId !== (config?.selectedShopId ?? '');
  const canSave = Boolean(config && !loading && !loadError && busy === null && configDirty && keystring.trim() && (!needsSharedSecret || sharedSecret.trim()));
  const canConnect = Boolean(config?.configured && config.hasSharedSecret && config.enabled && !loading && !loadError && busy === null && !configDirty);
  const grantedCount = !authorized || config?.grantedScopes == null
    ? undefined : config.scopes.filter(scope => config.grantedScopes?.includes(scope)).length;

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

  const shops = config?.shops ?? [];
  const shopOptions = shops.map(({ shopId, shopName, currencyCode }) => ({
    value: shopId,
    label: `${shopName} (${shopId}${currencyCode ? ` · ${currencyCode}` : ''})`,
  }));

  function close() {
    secretReveal.clear();
    setOpen(false);
  }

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
        selectedShopId: keystringChanged ? null : selectedShopId.trim() || null,
        revision: config?.revision ?? null,
      });
      if (action.current()) {
        setConfig(updated);
        setVerifyResult(null);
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
    if (!action || !authorized || !canConnect) return;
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
          close={close}
          bodyLayout="flush"
          width="wide"
          title={
            <IntegrationDialogIdentity
              id={app.id}
              name={app.name ?? 'Etsy'}
              badge={config && !loadError ? statusBadge(config.configured, config.enabled, config.health, authorized) : undefined}
              connected={config?.configured && config.enabled && authorized && config.health === 'healthy'}
            />
          }
          footer={
            <DialogFooter className={integrationDialogFooter}>
              <span role="status" className="flex items-center gap-1 text-xs text-muted-foreground">
                {loading ? (
                  <><Spinner className="size-3.5" /> 读取配置</>
                ) : loadError ? '读取失败' : config?.configured && !configDirty ? (
                  <><CircleCheck className="size-3.5 text-success-foreground" /> 配置已保存</>
                ) : configDirty && config?.configured ? '有未保存的修改' : '请先保存配置'}
              </span>
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <Button type="button" variant="ghost" size="sm" onClick={close}>关闭</Button>
                <Button type="button" variant="outline" size="sm" disabled={!canSave} onClick={handleSave}>
                  {busy === 'save' ? <Spinner className="size-3.5" /> : null}
                  保存配置
                </Button>
                <Button type="button" size="sm" disabled={!canConnect} onClick={handleStartOAuth}>
                  {authorized ? '重新授权' : '连接 Etsy 店铺'}
                  {busy === 'oauth' ? <Spinner className="size-3.5" /> : <ExternalLink className="size-3.5" />}
                </Button>
              </div>
            </DialogFooter>
          }
        >
          <div className="integration-form">
            {loadError ? (
              <Alert variant="destructive">
                <CircleAlert className="size-4" />
                <AlertDescription>{loadError}</AlertDescription>
              </Alert>
            ) : null}
            {config ? (
              <div className="contents" inert={loading || !!loadError} aria-busy={loading || undefined}>
                <Frame spacing="sm" className="min-w-0">
                  <FrameHeader>
                    <FrameTitle>连接配置</FrameTitle>
                  </FrameHeader>
                  <FramePanel className="grid min-w-0 gap-3">
                    <div className="integration-form-row">
                      <label htmlFor="etsy-keystring">
                        Keystring <span className="text-xs font-normal text-muted-foreground">Client ID</span>
                      </label>
                      <WorkspaceInput
                        appearance="surface" className="h-8 px-2.5" id="etsy-keystring" name="etsy-keystring"
                        autoComplete="off" data-lpignore="true" data-1p-ignore="true"
                        value={keystring} disabled={busy !== null} placeholder="输入 Etsy 应用 Keystring"
                        onChange={(e) => {
                          const next = e.target.value;
                          setKeystring(next);
                          if (next.trim() === keystring.trim()) return;
                          setSelectedShopId(next.trim() === config.keystring ? config.selectedShopId ?? '' : '');
                          if (config.configured) setSharedSecret('');
                          secretReveal.clear();
                          setVerifyResult(null);
                          setNotice('');
                          setError('');
                        }}
                      />
                    </div>
                    <div className="integration-form-row">
                      <label htmlFor="etsy-shared-secret">Shared Secret</label>
                      <IntegrationSecretInput
                        appearance="surface" id="etsy-shared-secret" label="Shared Secret" value={sharedSecret}
                        saved={!needsSharedSecret} revealed={secretReveal.revealed} revealBusy={secretReveal.busy}
                        required={needsSharedSecret} disabled={busy !== null}
                        placeholder={needsSharedSecret ? '输入 Etsy 应用 Shared Secret' : '已保存，输入新密钥可替换'}
                        onToggleReveal={secretReveal.toggle} onClearReveal={secretReveal.clear}
                        onChange={setSharedSecret}
                      />
                      {!needsSharedSecret && <small className="text-muted-foreground">留空保留已保存的密钥。</small>}
                    </div>
                  </FramePanel>
                </Frame>
                <Frame spacing="sm" className="min-w-0">
                  <FrameHeader className="flex-row flex-wrap items-center justify-between gap-2">
                    <FrameTitle>授权与回调</FrameTitle>
                    <Badge variant={grantedCount == null
                      ? 'outline' : grantedCount === config.scopes.length ? 'success-light' : 'warning-light'}>
                      {grantedCount != null
                        ? `已授权 ${grantedCount} / ${config.scopes.length}` : `申请 · ${config.scopes.length} 项`}
                    </Badge>
                  </FrameHeader>
                  <FramePanel className="grid min-w-0 gap-3">
                    <div className="integration-form-row">
                      <label htmlFor="etsy-callback-url">OAuth 回调地址</label>
                      <InputGroup className={integrationInputGroup}>
                        <InputGroupInput
                          id="etsy-callback-url" value={config.callbackUrl} title={config.callbackUrl}
                          readOnly className="min-w-0 text-(length:--font-size-ui)"
                        />
                        <InputGroupAddon align="inline-end">
                          <InputGroupButton
                            type="button" size="icon-xs" aria-label="复制回调地址"
                            title={callbackCopied ? '已复制' : '复制回调地址'} onClick={copyCallback}
                          >
                            {callbackCopied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                          </InputGroupButton>
                        </InputGroupAddon>
                      </InputGroup>
                    </div>
                    <IntegrationPermissions
                      scopes={config.scopes}
                      labels={etsyScopeLabels}
                      granted={authorized ? config.grantedScopes : undefined}
                      defaultOpen={grantedCount !== config.scopes.length}
                    />
                    {grantedCount !== config.scopes.length ? (
                      <small className="text-muted-foreground">
                        {!authorized
                          ? config.authorized ? '更换 Keystring 后需重新授权店铺。' : '连接店铺时将申请全部权限。'
                          : grantedCount == null
                            ? '现有令牌权限未确认，可重新授权后检查。'
                            : `已授予 ${grantedCount}/${config.scopes.length} 项，请重新授权补齐。`}
                      </small>
                    ) : null}
                  </FramePanel>
                </Frame>
              </div>
            ) : null}

            {config && authorized ? (
              <Frame spacing="sm" className="min-w-0" inert={loading || !!loadError}>
                <FrameHeader>
                  <FrameTitle>已授权店铺</FrameTitle>
                </FrameHeader>
                <FramePanel className="grid min-w-0 gap-3">
                  {shops.length > 0 ? (
                    <div className="integration-form-row">
                      <label htmlFor="etsy-shop">默认店铺</label>
                      <Select
                        items={shopOptions} value={selectedShopId || null} disabled={busy !== null}
                        onValueChange={(value: string | null) => { if (value) setSelectedShopId(value); }}
                      >
                        <SelectTrigger id="etsy-shop" className={integrationSelectTrigger}>
                          <SelectValue className="min-w-0 truncate" placeholder="选择一个店铺" />
                        </SelectTrigger>
                        <SelectContent>
                          {shopOptions.map(({ value, label }) => (
                            <SelectItem key={value} value={value}>{label}</SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  ) : (
                    <small className="text-muted-foreground">暂无店铺列表，请点击「验证与识别店铺」。</small>
                  )}
                  <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                    <Badge variant="outline">
                      {config.tokenExpiresAt ? '令牌已保存（支持自动续期）' : '已授权'}
                    </Badge>
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <Button type="button" variant="outline" size="xs" disabled={!canConnect} onClick={handleVerify}>
                        {busy === 'verify' ? <Spinner className="size-3.5" /> : <RefreshCw className="size-3.5" />}
                        验证与识别店铺
                      </Button>
                      <Button type="button" variant="outline" size="xs" disabled={busy !== null} onClick={handleDisconnect}>
                        {busy === 'disconnect' ? <Spinner className="size-3.5" /> : <Link2Off className="size-3.5" />}
                        断开本地连接
                      </Button>
                    </div>
                  </div>
                </FramePanel>
              </Frame>
            ) : null}

            {verifyResult ? (
              <Alert variant={verifyResult.state === 'verified' ? 'success' : 'destructive'}>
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
              <Alert variant="destructive">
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

// Only identify the saved origin here. The server validates the outbound target.
function medusaOrigin(raw: string) {
  try {
    const url = new URL(raw.trim().replace(/\/+$/, ''));
    if (url.protocol !== 'https:' || url.port || url.href !== `${url.origin}/`) return null;
    return url.origin.replace(/\.+$/, '');
  } catch {
    return null;
  }
}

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

  const configRead = useRef<AbortController | null>(null);
  const origin = medusaOrigin(baseUrl);
  const hasSavedKey = Boolean(config?.hasSecretApiKey && origin && origin === config.baseUrl);
  const keyReveal = useCredentialReveal('medusa_secret_api_key', config?.revision, open && canManage && !loading && hasSavedKey);

  useLayoutEffect(() => {
    if (!open || !canManage) {
      setLoading(true);
      return undefined;
    }
    const controller = new AbortController();
    configRead.current = controller;
    setConfig(null);
    setBusy(null);
    setLoading(true);
    setLoadError('');
    setError('');
    setTestResult(null);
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

  const stores = testResult?.state === 'verified'
    ? testResult.stores
    : hasSavedKey && !secretKey.trim() ? config?.stores ?? [] : [];
  const storeOptions = stores.map(({ id, name }) => ({ value: id, label: `${name} (${id})` }));
  const ready = Boolean(config && !loading && !loadError && busy === null && baseUrl.trim() && (hasSavedKey || secretKey.trim()));

  function close() {
    keyReveal.clear();
    setOpen(false);
  }

  async function handleTest() {
    const action = commerceAction(configRead.current, keyReveal.accountScope);
    if (!action || !ready) return;
    setBusy('test');
    setError('');
    try {
      const res = await commerceIntegrationsApi.testMedusa({
        baseUrl: baseUrl.trim(),
        secretApiKey: secretKey.trim() || undefined,
      });
      if (!action.current()) return;
      setTestResult(res);
      if (res.state === 'verified' && !res.stores.some(({ id }) => id === selectedStoreId)) {
        setSelectedStoreId(res.stores[0]?.id ?? '');
      }
    } catch (err) {
      if (!action.current()) return;
      const code = (err as ApiContractError)?.code ?? '';
      setTestResult(null);
      setError(commerceErrorMessages[code] ?? 'Medusa 只读验证失败。');
    } finally {
      if (action.current()) setBusy(null);
    }
  }

  async function handleSave() {
    const action = commerceAction(configRead.current, keyReveal.accountScope);
    if (!action || !ready) return;
    setBusy('save');
    setError('');
    try {
      const updated = await commerceIntegrationsApi.saveMedusa({
        baseUrl: baseUrl.trim(),
        secretApiKey: secretKey.trim() || undefined,
        selectedStoreId: stores.some(({ id }) => id === selectedStoreId) ? selectedStoreId : null,
        revision: config?.revision ?? null,
      });
      if (action.current()) {
        setConfig(updated);
        setBaseUrl(updated.baseUrl ?? baseUrl.trim());
        setSelectedStoreId(updated.selectedStoreId ?? '');
        setSecretKey('');
        setTestResult(null);
        keyReveal.clear();
        notify.success({
          title: updated.enabled && updated.health === 'healthy' ? 'Medusa 配置已保存并验通。' : 'Medusa 配置已保存。',
          scopeKey: keyReveal.accountScope,
        });
      }
      await action.refreshLifecycle();
    } catch (err) {
      const code = (err as ApiContractError)?.code ?? '';
      if (action.current()) setError(commerceErrorMessages[code] ?? '保存 Medusa 配置失败。');
    } finally {
      if (action.current()) setBusy(null);
    }
  }

  return (
    <>
      <Button type="button" variant="outline" size="sm" disabled={!canManage} onClick={() => setOpen(true)}>
        配置
      </Button>
      {canManage && open ? (
        <Modal
          close={close}
          bodyLayout="flush"
          width="wide"
          title={
            <IntegrationDialogIdentity
              id={app.id}
              name={app.name ?? 'Medusa'}
              badge={config && !loading && !loadError ? statusBadge(config.configured, config.enabled, config.health) : undefined}
              connected={config?.configured && config.enabled && config.health === 'healthy'}
            />
          }
          footer={
            <DialogFooter className={integrationDialogFooter}>
              <Button type="button" variant="outline" size="sm" disabled={!ready} onClick={handleTest}>
                {busy === 'test' ? <Spinner className="size-3.5" /> : null}
                只读验证连接
              </Button>
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <Button type="button" variant="ghost" size="sm" onClick={close}>关闭</Button>
                <Button type="button" size="sm" disabled={!ready} onClick={handleSave}>
                  {busy === 'save' ? <Spinner className="size-3.5" /> : null}
                  保存配置
                </Button>
              </div>
            </DialogFooter>
          }
        >
          <div className="integration-form">
            <Frame spacing="sm" className="min-w-0">
              <FrameHeader>
                <FrameTitle>连接配置</FrameTitle>
              </FrameHeader>
              <FramePanel
                className="grid min-w-0 gap-3"
                aria-busy={loading || undefined}
                aria-label={loading ? '正在读取配置' : undefined}
              >
                {loadError && !loading ? (
                  <Alert variant="destructive">
                    <CircleAlert className="size-4" />
                    <AlertDescription>{loadError}</AlertDescription>
                  </Alert>
                ) : (
                  <>
                    <div className="integration-form-row">
                      <label htmlFor="medusa-url">服务地址</label>
                      {loading ? <Skeleton className="h-8 w-full" /> : (
                        <WorkspaceInput
                          appearance="surface" className="h-8 px-2.5"
                          id="medusa-url" name="medusa-url" autoComplete="off" data-lpignore="true" data-1p-ignore="true"
                          value={baseUrl} disabled={busy !== null} required placeholder="https://admin.example.com"
                          onChange={(e) => {
                            const nextUrl = e.target.value;
                            const nextOrigin = medusaOrigin(nextUrl);
                            if (origin !== nextOrigin) {
                              keyReveal.clear();
                              if (origin) setSecretKey('');
                              setSelectedStoreId(nextOrigin === config?.baseUrl ? config.selectedStoreId ?? '' : '');
                            }
                            setBaseUrl(nextUrl);
                            setTestResult(null);
                            setError('');
                          }}
                        />
                      )}
                      <small className="text-muted-foreground">
                        仅接受公网 HTTPS 域名，禁止内网/回环/元数据地址与自动跳转。
                      </small>
                    </div>
                    <div className="integration-form-row">
                      <label htmlFor="medusa-secret">Admin Secret API Key</label>
                      {loading ? <Skeleton className="h-8 w-full" /> : (
                        <IntegrationSecretInput
                          appearance="surface" id="medusa-secret" label="Secret API Key" value={secretKey}
                          saved={hasSavedKey} revealed={keyReveal.revealed} revealBusy={keyReveal.busy}
                          required={!hasSavedKey} disabled={busy !== null}
                          placeholder={hasSavedKey
                            ? `已保存 (${config?.secretKeyMasked ?? '••••'})，留空保留旧值`
                            : config?.hasSecretApiKey ? '地址已变更，请输入新密钥' : 'sk_...'}
                          onToggleReveal={keyReveal.toggle} onClearReveal={keyReveal.clear}
                          onChange={(value) => {
                            setSecretKey(value);
                            setSelectedStoreId(hasSavedKey && !value.trim() ? config?.selectedStoreId ?? '' : '');
                            setTestResult(null);
                            setError('');
                          }}
                        />
                      )}
                      <small className="text-muted-foreground">
                        请使用 Admin Secret API Key（如 sk_...），不要使用 Storefront Publishable Key。
                      </small>
                    </div>
                    {!loading && storeOptions.length > 0 ? (
                      <div className="integration-form-row">
                        <label htmlFor="medusa-store">默认店铺</label>
                        <Select
                          items={storeOptions} value={selectedStoreId || null} disabled={busy !== null}
                          onValueChange={(value: string | null) => { if (value) setSelectedStoreId(value); }}
                        >
                          <SelectTrigger id="medusa-store" className={integrationSelectTrigger}>
                            <SelectValue className="min-w-0 truncate" placeholder="选择一个店铺" />
                          </SelectTrigger>
                          <SelectContent>
                            {storeOptions.map(({ value, label }) => (
                              <SelectItem key={value} value={value}>{label}</SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                    ) : null}
                    {!loading && testResult ? (
                      <Alert variant={testResult.state === 'verified' ? 'success' : 'destructive'}>
                        {testResult.state === 'verified' ? <CircleCheck className="size-4" /> : <CircleAlert className="size-4" />}
                        <AlertDescription>{testResult.message}</AlertDescription>
                      </Alert>
                    ) : null}
                    {!loading && (error || keyReveal.revealError) ? (
                      <Alert variant="destructive">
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
