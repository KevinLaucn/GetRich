import { useEffect, useRef, useState } from 'react';
import { CircleAlert, CircleCheck, ExternalLink, Eye, EyeOff, Link2Off, RefreshCw } from 'lucide-react';
import { Modal } from '@/components/common/Modal';
import { Alert, AlertDescription } from '@/components/reui/alert';
import { Badge } from '@/components/reui/badge';
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from '@/components/ui/input-group';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import {
  requestAccountOperation,
  type AmazonAdsConfigurationResponse,
  type AmazonAdsVerifyResponse,
  type AmazonSpApiConfigurationResponse,
  type AmazonSpApiTestResponse,
  type ApiContractError,
  type CommerceAmazonRegion,
  type EtsyConfigurationResponse,
  type EtsyVerifyResponse,
  type IntegrationCredential,
  type MedusaConfigurationResponse,
  type MedusaTestResponse,
} from '@/services/http-client';
import { commerceIntegrationsApi } from '@/services/integrations/commerce';
import { integrationStatuses } from '@/services/integrations/connection-state';
import type { IntegrationCardApp } from './IntegrationCard';
import { IntegrationDialogIdentity, integrationDialogFooter } from './integration-dialog-chrome';

const credentialVisibilityMs = 30_000;

const amazonRegionOptions: { value: CommerceAmazonRegion; label: string }[] = [
  { value: 'na', label: '北美 (NA)' },
  { value: 'eu', label: '欧洲 (EU)' },
  { value: 'fe', label: '远东 (FE)' },
];

const etsyReadonlyScopeOptions = [
  { id: 'shops_r', label: 'shops_r（只读店铺信息）' },
  { id: 'listings_r', label: 'listings_r（只读商品列表）' },
  { id: 'transactions_r', label: 'transactions_r（只读订单记录）' },
] as const;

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
  invalid_request: '输入参数有误，请检查必填字段格式。',
};

function useCredentialReveal(credential: IntegrationCredential, revision?: string | null) {
  const [revealed, setRevealed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [revealError, setRevealError] = useState('');
  const timerRef = useRef<number | undefined>(undefined);

  const clear = () => {
    if (timerRef.current) {
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
    setRevealed(null);
    setRevealError('');
  };

  useEffect(() => () => clear(), []);

  const toggle = async () => {
    if (!revision) return;
    if (revealed !== null) {
      clear();
      return;
    }
    setBusy(true);
    setRevealError('');
    try {
      const res = await requestAccountOperation('integrationCredentialReveal', {
        body: { credential, revision },
      });
      setRevealed(res.value);
      timerRef.current = window.setTimeout(() => setRevealed(null), credentialVisibilityMs);
    } catch {
      setRevealError('无法回显密钥，请确认当前为 HTTPS 或本机可信地址。');
    } finally {
      setBusy(false);
    }
  };

  return { revealed, busy, revealError, toggle, clear };
}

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
  initiallyOpen = false,
}: {
  app: IntegrationCardApp;
  canManage: boolean;
  initiallyOpen?: boolean;
}) {
  const [open, setOpen] = useState(canManage && initiallyOpen);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [config, setConfig] = useState<AmazonSpApiConfigurationResponse | null>(null);
  const [region, setRegion] = useState<CommerceAmazonRegion>('na');
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [refreshToken, setRefreshToken] = useState('');
  const [selectedMarketplaceId, setSelectedMarketplaceId] = useState('');
  const [testResult, setTestResult] = useState<AmazonSpApiTestResponse | null>(null);
  const [busy, setBusy] = useState<'test' | 'save' | null>(null);
  const [error, setError] = useState('');
  const [savedNotice, setSavedNotice] = useState(false);

  const secretReveal = useCredentialReveal('amazon_sp_client_secret', config?.revision);
  const tokenReveal = useCredentialReveal('amazon_sp_refresh_token', config?.revision);

  useEffect(() => {
    if (!open || !canManage) return undefined;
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
        setRegion(data.region);
        setClientId(data.clientId ?? '');
        setSelectedMarketplaceId(data.selectedMarketplaceId ?? '');
      })
      .catch(() => {
        if (!controller.signal.aborted) setLoadError('暂时无法读取 Amazon SP-API 配置。');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [open, canManage]);

  const marketplaces = testResult?.marketplaces?.length
    ? testResult.marketplaces
    : config?.marketplaces ?? [];

  async function handleTest() {
    setBusy('test');
    setError('');
    setSavedNotice(false);
    setTestResult(null);
    try {
      const res = await commerceIntegrationsApi.testAmazonSpApi({
        region,
        clientId: clientId.trim() || undefined,
        clientSecret: clientSecret.trim() || undefined,
        refreshToken: refreshToken.trim() || undefined,
      });
      setTestResult(res);
      if (res.marketplaces.length && !selectedMarketplaceId) {
        setSelectedMarketplaceId(res.marketplaces[0].marketplaceId);
      }
    } catch (err) {
      const code = (err as ApiContractError)?.code ?? '';
      setError(commerceErrorMessages[code] ?? 'SP-API 只读验证失败。');
    } finally {
      setBusy(null);
    }
  }

  async function handleSave() {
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
        clientId: clientId.trim(),
        clientSecret: clientSecret.trim() || undefined,
        refreshToken: refreshToken.trim() || undefined,
        selectedMarketplaceId: selectedMarketplaceId.trim() || undefined,
        revision: config?.revision ?? null,
      });
      setConfig(updated);
      setClientSecret('');
      setRefreshToken('');
      secretReveal.clear();
      tokenReveal.clear();
      setSelectedMarketplaceId(updated.selectedMarketplaceId ?? '');
      setSavedNotice(true);
      integrationStatuses.invalidate('lifecycle');
      await integrationStatuses.refresh('lifecycle', { force: true });
    } catch (err) {
      const code = (err as ApiContractError)?.code ?? '';
      setError(commerceErrorMessages[code] ?? '保存配置失败，请检查凭据与区域设置。');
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
            secretReveal.clear();
            tokenReveal.clear();
            setOpen(false);
          }}
          width="wide"
          title={
            <IntegrationDialogIdentity
              id={app.id}
              name={app.name ?? 'Amazon SP-API'}
              purpose={app.purpose}
              badge={statusBadge(config?.configured, config?.enabled, config?.health)}
            />
          }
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
          <Frame>
            <FrameHeader>
              <FrameTitle>连接配置</FrameTitle>
            </FrameHeader>
            <FramePanel className="grid gap-4">
              {loading ? (
                <div className="grid gap-3">
                  <Skeleton className="h-10 w-full" />
                  <Skeleton className="h-10 w-full" />
                  <Skeleton className="h-10 w-full" />
                </div>
              ) : loadError ? (
                <Alert variant="error">
                  <CircleAlert className="size-4" />
                  <AlertDescription>{loadError}</AlertDescription>
                </Alert>
              ) : (
                <>
                  <div className="grid gap-1.5">
                    <label htmlFor="sp-region" className="text-sm font-medium">
                      SP-API 区域端点
                    </label>
                    <Select
                      value={region}
                      onValueChange={(value: string | null) => {
                        if (!value) return;
                        setRegion(value as CommerceAmazonRegion);
                        setTestResult(null);
                      }}
                    >
                      <SelectTrigger id="sp-region">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {amazonRegionOptions.map((item) => (
                          <SelectItem key={item.value} value={item.value}>
                            {item.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="grid gap-1.5">
                    <label htmlFor="sp-client-id" className="text-sm font-medium">
                      LWA Client ID
                    </label>
                    <Input
                      id="sp-client-id"
                      value={clientId}
                      placeholder="amzn1.application-oa2-client...."
                      onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
                        setClientId(e.target.value);
                        setTestResult(null);
                      }}
                    />
                  </div>

                  <div className="grid gap-1.5">
                    <label htmlFor="sp-client-secret" className="text-sm font-medium">
                      LWA Client Secret
                    </label>
                    <InputGroup>
                      <InputGroupInput
                        id="sp-client-secret"
                        type={secretReveal.revealed !== null ? 'text' : 'password'}
                        value={secretReveal.revealed !== null ? secretReveal.revealed : clientSecret}
                        readOnly={secretReveal.revealed !== null}
                        placeholder={config?.hasClientSecret ? '已保存，留空保留旧值' : '输入 LWA Client Secret'}
                        onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
                          setClientSecret(e.target.value);
                          setTestResult(null);
                        }}
                      />
                      {config?.hasClientSecret ? (
                        <InputGroupAddon align="inline-end">
                          <InputGroupButton
                            type="button"
                            size="icon-xs"
                            aria-label="查看或隐藏 Client Secret"
                            disabled={secretReveal.busy}
                            onClick={secretReveal.toggle}
                          >
                            {secretReveal.revealed !== null ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                          </InputGroupButton>
                        </InputGroupAddon>
                      ) : null}
                    </InputGroup>
                  </div>

                  <div className="grid gap-1.5">
                    <label htmlFor="sp-refresh-token" className="text-sm font-medium">
                      自用应用 Refresh Token
                    </label>
                    <InputGroup>
                      <InputGroupInput
                        id="sp-refresh-token"
                        type={tokenReveal.revealed !== null ? 'text' : 'password'}
                        value={tokenReveal.revealed !== null ? tokenReveal.revealed : refreshToken}
                        readOnly={tokenReveal.revealed !== null}
                        placeholder={config?.hasRefreshToken ? '已保存，留空保留旧值' : 'Atzr|...'}
                        onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
                          setRefreshToken(e.target.value);
                          setTestResult(null);
                        }}
                      />
                      {config?.hasRefreshToken ? (
                        <InputGroupAddon align="inline-end">
                          <InputGroupButton
                            type="button"
                            size="icon-xs"
                            aria-label="查看或隐藏 Refresh Token"
                            disabled={tokenReveal.busy}
                            onClick={tokenReveal.toggle}
                          >
                            {tokenReveal.revealed !== null ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                          </InputGroupButton>
                        </InputGroupAddon>
                      ) : null}
                    </InputGroup>
                  </div>

                  {marketplaces.length > 0 ? (
                    <div className="grid gap-1.5">
                      <label htmlFor="sp-marketplace" className="text-sm font-medium">
                        默认 Marketplace
                      </label>
                      <Select
                        value={selectedMarketplaceId}
                        onValueChange={(value: string | null) => {
                          if (value) setSelectedMarketplaceId(value);
                        }}
                      >
                        <SelectTrigger id="sp-marketplace">
                          <SelectValue placeholder="选择卖家站点">
                            {(() => {
                              const found = marketplaces.find(
                                (mp) => mp.marketplaceId === selectedMarketplaceId,
                              );
                              return found
                                ? `${found.name} (${found.countryCode} · ${found.marketplaceId})`
                                : selectedMarketplaceId || undefined;
                            })()}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectContent>
                          {marketplaces.map((mp) => (
                            <SelectItem key={mp.marketplaceId} value={mp.marketplaceId}>
                              {mp.name} ({mp.countryCode} · {mp.marketplaceId})
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  ) : null}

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
                      <AlertDescription>Amazon SP-API 配置已保存并验通。</AlertDescription>
                    </Alert>
                  ) : null}

                  {error ? (
                    <Alert variant="error">
                      <CircleAlert className="size-4" />
                      <AlertDescription>{error}</AlertDescription>
                    </Alert>
                  ) : null}
                </>
              )}
            </FramePanel>
          </Frame>
        </Modal>
      ) : null}
    </>
  );
}

// ============================================================================
// Amazon Ads
// ============================================================================

export function AmazonAdsSettingsDialog({
  app,
  canManage,
  initiallyOpen = false,
}: {
  app: IntegrationCardApp;
  canManage: boolean;
  initiallyOpen?: boolean;
}) {
  const [open, setOpen] = useState(canManage && initiallyOpen);
  const [loading, setLoading] = useState(false);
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

  const secretReveal = useCredentialReveal('amazon_ads_client_secret', config?.revision);

  const loadConfig = (signal?: AbortSignal) => {
    setLoading(true);
    setLoadError('');
    void commerceIntegrationsApi
      .getAmazonAds(signal)
      .then((data) => {
        if (signal?.aborted) return;
        setConfig(data);
        setRegion(data.region);
        setClientId(data.clientId ?? '');
        setSelectedProfileId(data.selectedProfileId ?? '');
      })
      .catch(() => {
        if (!signal?.aborted) setLoadError('暂时无法读取 Amazon Ads 配置。');
      })
      .finally(() => {
        if (!signal?.aborted) setLoading(false);
      });
  };

  useEffect(() => {
    if (!open || !canManage) return undefined;
    const controller = new AbortController();
    setError('');
    setNotice('');
    setVerifyResult(null);
    setClientSecret('');
    secretReveal.clear();
    loadConfig(controller.signal);
    return () => controller.abort();
  }, [open, canManage]);

  const profiles = verifyResult?.profiles?.length ? verifyResult.profiles : config?.profiles ?? [];

  async function handleSave() {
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
      setConfig(updated);
      setClientSecret('');
      secretReveal.clear();
      setNotice('Amazon Ads 应用配置已保存。');
      integrationStatuses.invalidate('lifecycle');
      await integrationStatuses.refresh('lifecycle', { force: true });
    } catch (err) {
      const code = (err as ApiContractError)?.code ?? '';
      setError(commerceErrorMessages[code] ?? '保存配置失败。');
    } finally {
      setBusy(null);
    }
  }

  async function handleStartOAuth() {
    setBusy('oauth');
    setError('');
    setNotice('');
    try {
      const res = await commerceIntegrationsApi.startAmazonAdsOAuth();
      window.location.assign(res.authorizationUrl);
    } catch {
      setError('请先保存 Client ID 与 Client Secret 后再发起授权。');
      setBusy(null);
    }
  }

  async function handleVerify() {
    setBusy('verify');
    setError('');
    setNotice('');
    try {
      const res = await commerceIntegrationsApi.verifyAmazonAds();
      setVerifyResult(res);
      loadConfig();
      integrationStatuses.invalidate('lifecycle');
      await integrationStatuses.refresh('lifecycle', { force: true });
    } catch (err) {
      const code = (err as ApiContractError)?.code ?? '';
      setError(commerceErrorMessages[code] ?? '验证广告 Profile 失败。');
    } finally {
      setBusy(null);
    }
  }

  async function handleDisconnect() {
    setBusy('disconnect');
    setError('');
    setNotice('');
    try {
      const res = await commerceIntegrationsApi.disconnectAmazonAds();
      setNotice(res.message);
      setVerifyResult(null);
      setSelectedProfileId('');
      loadConfig();
      integrationStatuses.invalidate('lifecycle');
      await integrationStatuses.refresh('lifecycle', { force: true });
    } catch {
      setError('断开本地授权失败。');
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
            secretReveal.clear();
            setOpen(false);
          }}
          width="wide"
          title={
            <IntegrationDialogIdentity
              id={app.id}
              name={app.name ?? 'Amazon Ads'}
              purpose={app.purpose}
              badge={statusBadge(config?.configured, config?.enabled, config?.health, config?.authorized)}
            />
          }
          footer={
            <div className={integrationDialogFooter}>
              <div className="flex flex-wrap items-center gap-2">
                {config?.configured ? (
                  <Button type="button" variant="outline" size="sm" disabled={busy !== null} onClick={handleStartOAuth}>
                    {busy === 'oauth' ? <Spinner className="mr-1.5 size-3.5" /> : <ExternalLink className="mr-1.5 size-3.5" />}
                    {config.authorized ? '重新授权 LWA' : '前往 LWA 授权'}
                  </Button>
                ) : null}
                {config?.authorized ? (
                  <Button type="button" variant="outline" size="sm" disabled={busy !== null} onClick={handleVerify}>
                    {busy === 'verify' ? <Spinner className="mr-1.5 size-3.5" /> : <RefreshCw className="mr-1.5 size-3.5" />}
                    拉取 Profiles
                  </Button>
                ) : null}
              </div>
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
          <div className="grid gap-4">
            <Frame>
              <FrameHeader>
                <FrameTitle>连接配置</FrameTitle>
              </FrameHeader>
              <FramePanel className="grid gap-4">
                {loading ? (
                  <div className="grid gap-3">
                    <Skeleton className="h-10 w-full" />
                    <Skeleton className="h-10 w-full" />
                  </div>
                ) : loadError ? (
                  <Alert variant="error">
                    <CircleAlert className="size-4" />
                    <AlertDescription>{loadError}</AlertDescription>
                  </Alert>
                ) : (
                  <>
                    <div className="grid gap-1.5">
                      <label htmlFor="ads-region" className="text-sm font-medium">
                        Amazon Ads 区域
                      </label>
                      <Select
                        value={region}
                        onValueChange={(value: string | null) => {
                          if (value) setRegion(value as CommerceAmazonRegion);
                        }}
                      >
                        <SelectTrigger id="ads-region">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {amazonRegionOptions.map((item) => (
                            <SelectItem key={item.value} value={item.value}>
                              {item.label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>

                    <div className="grid gap-1.5">
                      <label htmlFor="ads-client-id" className="text-sm font-medium">
                        Ads LWA Client ID
                      </label>
                      <Input
                        id="ads-client-id"
                        value={clientId}
                        placeholder="amzn1.application-oa2-client...."
                        onChange={(e: React.ChangeEvent<HTMLInputElement>) => setClientId(e.target.value)}
                      />
                    </div>

                    <div className="grid gap-1.5">
                      <label htmlFor="ads-client-secret" className="text-sm font-medium">
                        Ads LWA Client Secret
                      </label>
                      <InputGroup>
                        <InputGroupInput
                          id="ads-client-secret"
                          type={secretReveal.revealed !== null ? 'text' : 'password'}
                          value={secretReveal.revealed !== null ? secretReveal.revealed : clientSecret}
                          readOnly={secretReveal.revealed !== null}
                          placeholder={config?.hasClientSecret ? '已保存，留空保留旧值' : '输入 Ads LWA Client Secret'}
                          onChange={(e: React.ChangeEvent<HTMLInputElement>) => setClientSecret(e.target.value)}
                        />
                        {config?.hasClientSecret ? (
                          <InputGroupAddon align="inline-end">
                            <InputGroupButton
                              type="button"
                              size="icon-xs"
                              aria-label="查看或隐藏 Client Secret"
                              disabled={secretReveal.busy}
                              onClick={secretReveal.toggle}
                            >
                              {secretReveal.revealed !== null ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                            </InputGroupButton>
                          </InputGroupAddon>
                        ) : null}
                      </InputGroup>
                    </div>

                    {config?.callbackUrl ? (
                      <div className="grid gap-1">
                        <span className="text-xs font-medium text-muted-foreground">OAuth 回调地址</span>
                        <code className="rounded bg-muted px-2 py-1 text-xs break-all">{config.callbackUrl}</code>
                      </div>
                    ) : null}
                  </>
                )}
              </FramePanel>
            </Frame>

            {config?.authorized ? (
              <Frame>
                <FrameHeader>
                  <FrameTitle>已授权账户与 Profile</FrameTitle>
                </FrameHeader>
                <FramePanel className="grid gap-3">
                  {profiles.length > 0 ? (
                    <div className="grid gap-1.5">
                      <label htmlFor="ads-profile" className="text-sm font-medium">
                        选定广告账户 Profile
                      </label>
                      <Select
                        value={selectedProfileId}
                        onValueChange={(value: string | null) => {
                          if (value) setSelectedProfileId(value);
                        }}
                      >
                        <SelectTrigger id="ads-profile">
                          <SelectValue placeholder="选择一个 Profile">
                            {(() => {
                              const found = profiles.find((p) => p.profileId === selectedProfileId);
                              return found
                                ? `${found.accountName} (${found.countryCode} · ${found.profileId})`
                                : selectedProfileId || undefined;
                            })()}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectContent>
                          {profiles.map((p) => (
                            <SelectItem key={p.profileId} value={p.profileId}>
                              {p.accountName} ({p.countryCode} · {p.profileId})
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  ) : (
                    <small className="text-muted-foreground">暂未拉取到广告 Profile，请点击「拉取 Profiles」。</small>
                  )}

                  <div className="flex justify-end">
                    <Button type="button" variant="outline" size="xs" disabled={busy !== null} onClick={handleDisconnect}>
                      <Link2Off className="mr-1 size-3.5" />
                      断开本地授权
                    </Button>
                  </div>
                </FramePanel>
              </Frame>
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

export function EtsySettingsDialog({
  app,
  canManage,
  initiallyOpen = false,
}: {
  app: IntegrationCardApp;
  canManage: boolean;
  initiallyOpen?: boolean;
}) {
  const [open, setOpen] = useState(canManage && initiallyOpen);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [config, setConfig] = useState<EtsyConfigurationResponse | null>(null);
  const [keystring, setKeystring] = useState('');
  const [sharedSecret, setSharedSecret] = useState('');
  const [scopes, setScopes] = useState<string[]>(['shops_r']);
  const [selectedShopId, setSelectedShopId] = useState('');
  const [verifyResult, setVerifyResult] = useState<EtsyVerifyResponse | null>(null);
  const [busy, setBusy] = useState<'save' | 'oauth' | 'verify' | 'disconnect' | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const secretReveal = useCredentialReveal('etsy_shared_secret', config?.revision);

  const loadConfig = (signal?: AbortSignal) => {
    setLoading(true);
    setLoadError('');
    void commerceIntegrationsApi
      .getEtsy(signal)
      .then((data) => {
        if (signal?.aborted) return;
        setConfig(data);
        setKeystring(data.keystring ?? '');
        setScopes(data.scopes.length ? data.scopes : ['shops_r']);
        setSelectedShopId(data.selectedShopId ?? '');
      })
      .catch(() => {
        if (!signal?.aborted) setLoadError('暂时无法读取 Etsy 配置。');
      })
      .finally(() => {
        if (!signal?.aborted) setLoading(false);
      });
  };

  useEffect(() => {
    if (!open || !canManage) return undefined;
    const controller = new AbortController();
    setError('');
    setNotice('');
    setVerifyResult(null);
    setSharedSecret('');
    secretReveal.clear();
    loadConfig(controller.signal);
    return () => controller.abort();
  }, [open, canManage]);

  const shops = verifyResult?.shops?.length ? verifyResult.shops : config?.shops ?? [];

  function toggleScope(scopeId: string, checked: boolean) {
    setScopes((prev) => {
      const next = checked
        ? Array.from(new Set([...prev, scopeId]))
        : prev.filter((item) => item !== scopeId);
      return next.length ? next : ['shops_r'];
    });
  }

  async function handleSave() {
    if (!keystring.trim()) {
      setError('请填写 Etsy App Keystring (Client ID)。');
      return;
    }
    setBusy('save');
    setError('');
    setNotice('');
    try {
      const updated = await commerceIntegrationsApi.saveEtsy({
        keystring: keystring.trim(),
        sharedSecret: sharedSecret.trim() || undefined,
        scopes,
        selectedShopId: selectedShopId.trim() || null,
        revision: config?.revision ?? null,
      });
      setConfig(updated);
      setSharedSecret('');
      secretReveal.clear();
      setNotice('Etsy 应用配置已保存。');
      integrationStatuses.invalidate('lifecycle');
      await integrationStatuses.refresh('lifecycle', { force: true });
    } catch (err) {
      const code = (err as ApiContractError)?.code ?? '';
      setError(commerceErrorMessages[code] ?? '保存 Etsy 配置失败。');
    } finally {
      setBusy(null);
    }
  }

  async function handleStartOAuth() {
    setBusy('oauth');
    setError('');
    setNotice('');
    try {
      const res = await commerceIntegrationsApi.startEtsyOAuth();
      window.location.assign(res.authorizationUrl);
    } catch {
      setError('请先保存 Keystring 后再发起 Etsy PKCE 授权。');
      setBusy(null);
    }
  }

  async function handleVerify() {
    setBusy('verify');
    setError('');
    setNotice('');
    try {
      const res = await commerceIntegrationsApi.verifyEtsy();
      setVerifyResult(res);
      loadConfig();
      integrationStatuses.invalidate('lifecycle');
      await integrationStatuses.refresh('lifecycle', { force: true });
    } catch (err) {
      const code = (err as ApiContractError)?.code ?? '';
      setError(commerceErrorMessages[code] ?? '验证 Etsy 店铺失败。');
    } finally {
      setBusy(null);
    }
  }

  async function handleDisconnect() {
    setBusy('disconnect');
    setError('');
    setNotice('');
    try {
      const res = await commerceIntegrationsApi.disconnectEtsy();
      setNotice(res.message);
      setVerifyResult(null);
      setSelectedShopId('');
      loadConfig();
      integrationStatuses.invalidate('lifecycle');
      await integrationStatuses.refresh('lifecycle', { force: true });
    } catch {
      setError('断开本地 Etsy 连接失败。');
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
            secretReveal.clear();
            setOpen(false);
          }}
          width="wide"
          title={
            <IntegrationDialogIdentity
              id={app.id}
              name={app.name ?? 'Etsy'}
              purpose={app.purpose}
              badge={statusBadge(config?.configured, config?.enabled, config?.health, config?.authorized)}
            />
          }
          footer={
            <div className={integrationDialogFooter}>
              <div className="flex flex-wrap items-center gap-2">
                {config?.configured ? (
                  <Button type="button" variant="outline" size="sm" disabled={busy !== null} onClick={handleStartOAuth}>
                    {busy === 'oauth' ? <Spinner className="mr-1.5 size-3.5" /> : <ExternalLink className="mr-1.5 size-3.5" />}
                    {config.authorized ? '重新 PKCE 授权' : 'OAuth 2.0 PKCE 授权'}
                  </Button>
                ) : null}
                {config?.authorized ? (
                  <Button type="button" variant="outline" size="sm" disabled={busy !== null} onClick={handleVerify}>
                    {busy === 'verify' ? <Spinner className="mr-1.5 size-3.5" /> : <RefreshCw className="mr-1.5 size-3.5" />}
                    验证与识别店铺
                  </Button>
                ) : null}
              </div>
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
          <div className="grid gap-4">
            <Frame>
              <FrameHeader>
                <FrameTitle>连接配置</FrameTitle>
              </FrameHeader>
              <FramePanel className="grid gap-4">
                {loading ? (
                  <div className="grid gap-3">
                    <Skeleton className="h-10 w-full" />
                    <Skeleton className="h-10 w-full" />
                  </div>
                ) : loadError ? (
                  <Alert variant="error">
                    <CircleAlert className="size-4" />
                    <AlertDescription>{loadError}</AlertDescription>
                  </Alert>
                ) : (
                  <>
                    <div className="grid gap-1.5">
                      <label htmlFor="etsy-keystring" className="text-sm font-medium">
                        Etsy Keystring (Client ID)
                      </label>
                      <Input
                        id="etsy-keystring"
                        value={keystring}
                        placeholder="输入 Etsy 应用 Keystring"
                        onChange={(e: React.ChangeEvent<HTMLInputElement>) => setKeystring(e.target.value)}
                      />
                    </div>

                    <div className="grid gap-1.5">
                      <label htmlFor="etsy-shared-secret" className="text-sm font-medium">
                        Shared Secret（可选）
                      </label>
                      <InputGroup>
                        <InputGroupInput
                          id="etsy-shared-secret"
                          type={secretReveal.revealed !== null ? 'text' : 'password'}
                          value={secretReveal.revealed !== null ? secretReveal.revealed : sharedSecret}
                          readOnly={secretReveal.revealed !== null}
                          placeholder={config?.hasSharedSecret ? '已保存，留空保留旧值' : 'PKCE 授权可留空'}
                          onChange={(e: React.ChangeEvent<HTMLInputElement>) => setSharedSecret(e.target.value)}
                        />
                        {config?.hasSharedSecret ? (
                          <InputGroupAddon align="inline-end">
                            <InputGroupButton
                              type="button"
                              size="icon-xs"
                              aria-label="查看或隐藏 Shared Secret"
                              disabled={secretReveal.busy}
                              onClick={secretReveal.toggle}
                            >
                              {secretReveal.revealed !== null ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                            </InputGroupButton>
                          </InputGroupAddon>
                        ) : null}
                      </InputGroup>
                    </div>

                    <div className="grid gap-2">
                      <span className="text-sm font-medium">最小只读权限 Scopes</span>
                      <div className="grid gap-2">
                        {etsyReadonlyScopeOptions.map((item) => {
                          const checked = scopes.includes(item.id);
                          return (
                            <label key={item.id} className="flex items-center gap-2 text-sm">
                              <Checkbox
                                checked={checked}
                                disabled={item.id === 'shops_r'}
                                onCheckedChange={(next: boolean) => toggleScope(item.id, next)}
                              />
                              <span>{item.label}</span>
                            </label>
                          );
                        })}
                      </div>
                    </div>

                    {config?.callbackUrl ? (
                      <div className="grid gap-1">
                        <span className="text-xs font-medium text-muted-foreground">OAuth 2.0 PKCE 回调地址</span>
                        <code className="rounded bg-muted px-2 py-1 text-xs break-all">{config.callbackUrl}</code>
                      </div>
                    ) : null}
                  </>
                )}
              </FramePanel>
            </Frame>

            {config?.authorized ? (
              <Frame>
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
                    <Button type="button" variant="outline" size="xs" disabled={busy !== null} onClick={handleDisconnect}>
                      <Link2Off className="mr-1 size-3.5" />
                      断开本地连接
                    </Button>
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
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [config, setConfig] = useState<MedusaConfigurationResponse | null>(null);
  const [baseUrl, setBaseUrl] = useState('');
  const [secretKey, setSecretKey] = useState('');
  const [selectedStoreId, setSelectedStoreId] = useState('');
  const [testResult, setTestResult] = useState<MedusaTestResponse | null>(null);
  const [busy, setBusy] = useState<'test' | 'save' | null>(null);
  const [error, setError] = useState('');
  const [savedNotice, setSavedNotice] = useState(false);

  const keyReveal = useCredentialReveal('medusa_secret_api_key', config?.revision);

  useEffect(() => {
    if (!open || !canManage) return undefined;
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
  }, [open, canManage]);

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
      integrationStatuses.invalidate('lifecycle');
      await integrationStatuses.refresh('lifecycle', { force: true });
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
          width="wide"
          title={
            <IntegrationDialogIdentity
              id={app.id}
              name={app.name ?? 'Medusa'}
              purpose={app.purpose}
              badge={statusBadge(config?.configured, config?.enabled, config?.health)}
            />
          }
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
          <Frame>
            <FrameHeader>
              <FrameTitle>连接配置</FrameTitle>
            </FrameHeader>
            <FramePanel className="grid gap-4">
              {loading ? (
                <div className="grid gap-3">
                  <Skeleton className="h-10 w-full" />
                  <Skeleton className="h-10 w-full" />
                </div>
              ) : loadError ? (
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
                    <Input
                      id="medusa-url"
                      value={baseUrl}
                      placeholder="https://admin.example.com"
                      onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
                        setBaseUrl(e.target.value);
                        setTestResult(null);
                      }}
                    />
                    <small className="text-muted-foreground">
                      仅接受公网 HTTPS 域名，禁止内网/回环/元数据地址与自动跳转。
                    </small>
                  </div>

                  <div className="grid gap-1.5">
                    <label htmlFor="medusa-secret" className="text-sm font-medium">
                      v2 Admin Secret API Key
                    </label>
                    <InputGroup>
                      <InputGroupInput
                        id="medusa-secret"
                        type={keyReveal.revealed !== null ? 'text' : 'password'}
                        value={keyReveal.revealed !== null ? keyReveal.revealed : secretKey}
                        readOnly={keyReveal.revealed !== null}
                        placeholder={
                          config?.hasSecretApiKey
                            ? `已保存 (${config.secretKeyMasked ?? '••••'})，留空保留旧值`
                            : 'sk_...'
                        }
                        onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
                          setSecretKey(e.target.value);
                          setTestResult(null);
                        }}
                      />
                      {config?.hasSecretApiKey ? (
                        <InputGroupAddon align="inline-end">
                          <InputGroupButton
                            type="button"
                            size="icon-xs"
                            aria-label="查看或隐藏 Secret API Key"
                            disabled={keyReveal.busy}
                            onClick={keyReveal.toggle}
                          >
                            {keyReveal.revealed !== null ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                          </InputGroupButton>
                        </InputGroupAddon>
                      ) : null}
                    </InputGroup>
                    <small className="text-muted-foreground">
                      请使用 Admin Secret API Key（如 sk_...），不要使用 Storefront Publishable Key。
                    </small>
                  </div>

                  {stores.length > 0 ? (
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

                  {testResult ? (
                    <Alert variant={testResult.state === 'verified' ? 'success' : 'error'}>
                      {testResult.state === 'verified' ? <CircleCheck className="size-4" /> : <CircleAlert className="size-4" />}
                      <AlertDescription>{testResult.message}</AlertDescription>
                    </Alert>
                  ) : null}

                  {savedNotice ? (
                    <Alert variant="success">
                      <CircleCheck className="size-4" />
                      <AlertDescription>Medusa 配置已保存并验通。</AlertDescription>
                    </Alert>
                  ) : null}

                  {error || keyReveal.revealError ? (
                    <Alert variant="error">
                      <CircleAlert className="size-4" />
                      <AlertDescription>{error || keyReveal.revealError}</AlertDescription>
                    </Alert>
                  ) : null}
                </>
              )}
            </FramePanel>
          </Frame>
        </Modal>
      ) : null}
    </>
  );
}
