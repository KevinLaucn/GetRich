import { useLayoutEffect, useRef, useState } from 'react';
import { Check, Circle, CircleAlert, CircleCheck, Clock3, Copy, ExternalLink, Link2Off, Plus, RefreshCw } from 'lucide-react';
import { WorkspaceTabs, WorkspaceTabList, WorkspaceTab, WorkspaceTabPanel } from '@/components/common/WorkspaceTabs';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { useIsMobile } from '@/hooks/use-mobile';
import { Modal } from '@/components/common/Modal';
import { DateTimeText } from '@/components/common/datetime';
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
  type AmazonSpApiAuthorization,
  type AmazonSpApiPreset,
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

type SellerTab = {
  key: string;
  label: string;
  region: CommerceAmazonRegion;
  preset?: AmazonSpApiPreset;
  grant?: AmazonSpApiAuthorization;
};

const presets: SellerTab[] = [
  { key: 'preset-na', label: '北美', region: 'na', preset: 'na' },
  { key: 'preset-eu', label: '欧洲 / 中东', region: 'eu', preset: 'eu' },
  { key: 'preset-jp', label: '日本', region: 'fe', preset: 'jp' },
  { key: 'preset-au', label: '澳大利亚', region: 'fe', preset: 'au' },
];
const newSeller: SellerTab = { key: 'new', label: '新增授权', region: 'na' };

function sellerTabs(config: AmazonSpApiConfigurationResponse) {
  const tabs = presets.map((preset) => {
    const grant = config.authorizations.find((a) => a.preset === preset.preset);
    return grant ? { ...preset, key: grant.id, grant } : preset;
  });
  // Unassigned grants, including pre-upgrade records, keep their own identity.
  for (const grant of config.authorizations) {
    if (!tabs.some((tab) => tab.grant?.id === grant.id)) {
      tabs.push({ key: grant.id, label: grant.name, region: grant.region, grant });
    }
  }
  return tabs;
}

function sellerDraft(tab: SellerTab, config: AmazonSpApiConfigurationResponse) {
  const grant = tab.grant;
  return {
    name: grant?.name ?? (tab.preset ? tab.label : ''),
    sellerId: grant?.sellerId ?? '',
    region: tab.region,
    refreshToken: '',
    marketplace: grant?.selectedMarketplaceId ?? '',
    makeDefault: !config.configured || grant?.id === config.defaultAuthorizationId,
  };
}

function SellerStatus({ grant, test, changed }: {
  grant?: AmazonSpApiAuthorization;
  test?: AmazonSpApiTestResponse | null;
  changed: boolean;
}) {
  if (test?.state === 'verified') {
    return <Badge variant="success-light"><CircleCheck />验证通过</Badge>;
  }
  if (test || (!changed && ['error', 'auth_expired'].includes(grant?.health ?? ''))) {
    return <Badge variant="destructive-light"><CircleAlert />
      {!test && grant?.health === 'auth_expired' ? '授权失效' : '验证失败'}
    </Badge>;
  }
  if (changed) return <Badge variant="warning-light"><Clock3 />待验证</Badge>;
  if (!grant?.hasRefreshToken) return <Badge variant="outline"><Circle />未配置</Badge>;
  if (grant.health === 'healthy') return <Badge variant="success-light"><CircleCheck />已验证</Badge>;
  return <Badge variant="warning-light"><Clock3 />已保存待验证</Badge>;
}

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
  const [loadedScope, setLoadedScope] = useState<string | null>(null);
  const [loadError, setLoadError] = useState('');
  const [config, setConfig] = useState<AmazonSpApiConfigurationResponse | null>(null);
  const [tabKey, setTabKey] = useState(presets[0].key);
  const [draft, setDraft] = useState<ReturnType<typeof sellerDraft> | null>(null);
  const [leave, setLeave] = useState<string | null>(null);
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [testResult, setTestResult] = useState<AmazonSpApiTestResponse | null>(null);
  const [busy, setBusy] = useState<'test' | 'save' | null>(null);
  const [error, setError] = useState('');
  const mobile = useIsMobile();
  const configRead = useRef<AbortController | null>(null);
  const attempt = useRef(0);
  const tabs = config ? sellerTabs(config) : [...presets];
  if (tabKey === newSeller.key) tabs.push(newSeller);
  const tab = tabs.find((entry) => entry.key === tabKey) ?? tabs[0];
  const selected = tab.grant;
  const clientChanged = clientId.trim() !== (config?.clientId ?? '');
  const secretChanged = clientChanged || !!clientSecret.trim();
  const needsSecret = !config?.hasClientSecret || clientChanged;
  const needsToken = !selected?.hasRefreshToken || selected.region !== draft?.region || clientChanged;
  const allowReveal = open && active && canManage && !!config && !busy;
  const secretReveal = useCredentialReveal('amazon_sp_client_secret', config?.revision, allowReveal && !needsSecret);
  const tokenReveal = useCredentialReveal('amazon_sp_refresh_token', config?.revision,
    allowReveal && !needsToken && !secretChanged, selected?.id);
  const dialogReady = loadedScope !== null && loadedScope === secretReveal.accountScope;

  function loadSelection(data: AmazonSpApiConfigurationResponse, key: string) {
    ++attempt.current;
    const next = key === newSeller.key ? newSeller : sellerTabs(data).find((item) => item.key === key) ?? presets[0];
    setTabKey(next.key);
    setDraft(sellerDraft(next, data));
    setTestResult(null);
    setBusy(null);
    setError('');
    tokenReveal.clear();
    secretReveal.clear();
  }

  useLayoutEffect(() => {
    setLoadedScope(null);
    setConfig(null);
    setDraft(null);
    setClientSecret('');
    setBusy(null);
    setLeave(null);
    setLoadError('');
    setError('');
    setTestResult(null);
    if (!open || !canManage || !active) {
      if (open) setOpen(false);
      return;
    }
    const controller = new AbortController();
    configRead.current = controller;
    void commerceIntegrationsApi.getAmazonSpApi(controller.signal).then((data) => {
      if (controller.signal.aborted) return;
      setConfig(data);
      setClientId(data.clientId ?? '');
      loadSelection(data, data.defaultAuthorizationId ?? presets[0].key);
    }).catch(() => {
      if (!controller.signal.aborted) setLoadError('暂时无法读取 Amazon SP-API 配置。');
    }).finally(() => {
      if (!controller.signal.aborted) setLoadedScope(secretReveal.accountScope);
    });
    return () => controller.abort();
  }, [open, canManage, active, secretReveal.accountScope]);

  const baseline = config && sellerDraft(tab, config);
  const dirty = draft && baseline && (Object.keys(baseline) as (keyof typeof draft)[]).some(
    (field) => draft[field] !== baseline[field],
  );
  const tokenChanged = !!draft?.refreshToken.trim() || draft?.region !== tab.region;
  const markets = (testResult?.marketplaces ?? (!secretChanged && !tokenChanged ? selected?.marketplaces : []) ?? [])
    .filter((m) => m.isParticipating);
  const canSubmit = !!(config && draft && !busy && clientId.trim() &&
    (!needsSecret || clientSecret.trim()) && (!needsToken || draft.refreshToken.trim()));
  const lockClientId = !!config?.configured && (config.authorizations.length > 1 || !selected);
  const replacingApp = config?.configured && clientChanged;
  const sharedDraftOnly = !!leave && secretChanged && !replacingApp && !dirty;

  function switchTo(key: string, discardShared = false) {
    setLeave(null);
    if (!key) {
      configRead.current?.abort();
      setOpen(false);
    } else if (config) {
      if (replacingApp || discardShared) {
        setClientId(config.clientId ?? '');
        setClientSecret('');
      }
      loadSelection(config, key);
    }
  }

  function requestSwitch(key: string) {
    if (busy === 'save' || key === tabKey) return;
    if (dirty || secretChanged) setLeave(key);
    else switchTo(key);
  }

  function credentialsEdited() {
    setTestResult(null);
    setError('');
    tokenReveal.clear();
  }

  async function submit(mode: 'test' | 'save') {
    const action = commerceAction(configRead.current, secretReveal.accountScope);
    if (!action || !config || !draft || !canSubmit) return;
    const version = ++attempt.current;
    const current = () => action.current() && version === attempt.current;
    const credentials = {
      authorizationId: selected?.id,
      newAuthorization: !selected,
      region: draft.region,
      clientId: clientId.trim(),
      clientSecret: clientSecret.trim() || undefined,
      refreshToken: draft.refreshToken.trim() || undefined,
    };
    setBusy(mode);
    setError('');
    try {
      if (mode === 'test') {
        const result = await commerceIntegrationsApi.testAmazonSpApi(credentials);
        if (!current()) return;
        setTestResult(result);
        if (result.state === 'verified') {
          const sites = result.marketplaces.filter((site) => site.isParticipating);
          const preferred = sites.find((site) => site.marketplaceId === draft.marketplace)
            ?? sites.find((site) => site.countryCode.toLowerCase() === tab.preset) ?? sites[0];
          setDraft({ ...draft, marketplace: preferred?.marketplaceId ?? '' });
        }
        return;
      }
      const updated = await commerceIntegrationsApi.saveAmazonSpApi({
        ...credentials,
        preset: selected ? undefined : tab.preset,
        name: draft.name.trim(),
        sellerId: draft.sellerId.trim(),
        makeDefault: draft.makeDefault,
        selectedMarketplaceId: markets.find((site) => site.marketplaceId === draft.marketplace)?.marketplaceId,
        revision: config.revision ?? null,
      });
      if (current()) {
        const savedId = selected?.id ?? updated.authorizations.find(
          (grant) => !config.authorizations.some((old) => old.id === grant.id),
        )?.id;
        setConfig(updated);
        setClientId(updated.clientId ?? '');
        setClientSecret('');
        loadSelection(updated, savedId ?? updated.defaultAuthorizationId ?? presets[0].key);
        notify.success({ title: 'Amazon SP-API 配置已保存。', scopeKey: secretReveal.accountScope });
      }
      await action.refreshLifecycle();
    } catch (err) {
      if (!current()) return;
      const code = (err as ApiContractError)?.code ?? '';
      const message = commerceErrorMessages[code] ?? (mode === 'test' ? '只读验证失败。' : '保存配置失败。');
      const recheckingOthers = secretChanged && config.authorizations.some((a) => a.id !== selected?.id);
      if (mode === 'test' || (!recheckingOthers && ['invalid_credentials', 'insufficient_access'].includes(code))) {
        setTestResult({ state: code || 'error', message, marketplaces: [] });
      } else {
        setTestResult(null);
        setError(message);
      }
    } finally {
      if (current()) setBusy(null);
    }
  }
  return (
    <>
      <Button type="button" variant="outline" size="sm" disabled={!canManage}
        aria-busy={open && !dialogReady || undefined} onClick={() => setOpen(!open)}>
        {open && !dialogReady ? <><Spinner className="size-3.5" />取消读取</> : '配置'}
      </Button>
      {canManage && open && active && dialogReady && (
        <Modal close={() => requestSwitch('')} dismissDisabled={busy === 'save'}
          bodyLayout="flush" width="wide"
          title={<IntegrationDialogIdentity id={app.id} name={app.name ?? 'Amazon SP-API'}
            badge={config?.configured && !config.enabled ? '已停用' : undefined} />}
          footer={
            <DialogFooter className={integrationDialogFooter}>
              <Button type="button" variant="ghost" size="sm" disabled={busy === 'save'} onClick={() => requestSwitch('')}>关闭</Button>
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <Button type="button" size="sm" variant="outline" disabled={!canSubmit} onClick={() => submit('test')}>
                  {busy === 'test' ? <Spinner className="size-3.5" /> : <RefreshCw className="size-3.5" />}
                  验证连接
                </Button>
                <Button type="button" size="sm" disabled={!canSubmit || !draft?.name.trim()} onClick={() => submit('save')}>
                  {busy === 'save' && <Spinner className="size-3.5" />}
                  保存配置
                </Button>
              </div>
            </DialogFooter>
          }
        >
          <div className="integration-form">
            <Frame spacing="sm">
              <FrameHeader><FrameTitle>连接配置</FrameTitle></FrameHeader>
              <FramePanel className="grid min-w-0 gap-3">
                {loadError ? (
                  <Alert variant="destructive"><CircleAlert /><AlertDescription>{loadError}</AlertDescription></Alert>
                ) : (
                  <>
                    <div className="integration-form-row">
                      <label htmlFor="sp-client-id">LWA Client ID</label>
                      <WorkspaceInput appearance="surface" className="h-8 px-2.5"
                        id="sp-client-id" name="sp-client-id" autoComplete="off" data-lpignore="true" data-1p-ignore="true"
                        value={clientId} disabled={!!busy || lockClientId} placeholder="输入 LWA Client ID"
                        onChange={(e) => {
                          setClientId(e.target.value);
                          secretReveal.clear();
                          credentialsEdited();
                        }} />
                    </div>
                    <div className="integration-form-row">
                      <label htmlFor="sp-client-secret">LWA Client Secret</label>
                      <IntegrationSecretInput key={tab.key} appearance="surface" id="sp-client-secret" label="Client Secret"
                        value={clientSecret} saved={!needsSecret} revealed={secretReveal.revealed}
                        revealBusy={secretReveal.busy} required={needsSecret} disabled={!!busy}
                        placeholder={needsSecret ? '输入 LWA Client Secret' : '已保存，留空保留'}
                        onToggleReveal={secretReveal.toggle} onClearReveal={secretReveal.clear}
                        onChange={(value) => { setClientSecret(value); credentialsEdited(); }} />
                      {secretChanged && config?.configured && (
                        <small className="text-muted-foreground">
                          {config.enabled ? '保存时将重新验证全部卖家授权，任一失败则不更新。' : '服务已停用，更新后需重新验证授权。'}
                        </small>
                      )}
                    </div>
                  </>
                )}
              </FramePanel>
            </Frame>
            {config && draft && (
              <Frame spacing="sm">
                <FrameHeader className="flex-row items-center justify-between gap-2">
                  <FrameTitle>卖家授权</FrameTitle>
                  <Button size="sm" type="button" variant="ghost" disabled={busy === 'save' || tab === newSeller}
                    onClick={() => requestSwitch(newSeller.key)}><Plus />新增授权</Button>
                </FrameHeader>
                <FramePanel>
                  <WorkspaceTabs value={tab.key} onValueChange={requestSwitch}
                    orientation={mobile ? 'horizontal' : 'vertical'} className="min-w-0 gap-4">
                    <WorkspaceTabList aria-label="卖家授权" density="comfortable"
                      className="grid w-full min-w-0 grid-cols-2 md:flex md:w-48 md:shrink-0">
                      {tabs.map((item) => (
                        <WorkspaceTab key={item.key} value={item.key} disabled={busy === 'save'}
                          className="min-w-0 flex-col items-start gap-1.5 text-start">
                          <span className="flex w-full min-w-0 items-center gap-1.5">
                            <span className="truncate" title={item.label}>{item.label}</span>
                            {item !== newSeller && <span className="text-xs text-muted-foreground">{item.region.toUpperCase()}</span>}
                          </span>
                          <span className="flex flex-wrap items-center gap-1">
                            <SellerStatus grant={item.grant} test={item === tab ? testResult : null}
                              changed={!!(item.grant && secretChanged) || (item === tab && tokenChanged)} />
                            {item.grant && item.grant.id === config.defaultAuthorizationId && <Badge variant="secondary">默认</Badge>}
                          </span>
                        </WorkspaceTab>
                      ))}
                    </WorkspaceTabList>
                    <WorkspaceTabPanel value={tab.key} key={tab.key} className="grid min-w-0 content-start gap-3">
                      <div className="grid min-w-0 gap-3 sm:grid-cols-2">
                        <div className="grid min-w-0 gap-1.5">
                          <label className="font-medium" htmlFor="sp-authorization-name">授权名称</label>
                          <WorkspaceInput appearance="surface" className="h-8 px-2.5" id="sp-authorization-name"
                            value={draft.name} disabled={!!busy} placeholder="输入授权名称" maxLength={80}
                            onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
                        </div>
                        <div className="grid min-w-0 gap-1.5">
                          <label className="font-medium" htmlFor="sp-seller">Seller ID <span className="text-xs font-normal text-muted-foreground">可选</span></label>
                          <WorkspaceInput appearance="surface" className="h-8 px-2.5" id="sp-seller" placeholder="输入卖家 ID"
                            value={draft.sellerId} disabled={!!busy} maxLength={64}
                            onChange={(e) => setDraft({ ...draft, sellerId: e.target.value })} />
                        </div>
                      </div>
                      {!tab.preset && (
                        <div className="grid gap-1.5">
                          <label className="font-medium" htmlFor="sp-region">区域</label>
                          <Select items={amazonRegionOptions} value={draft.region} disabled={!!busy}
                            onValueChange={(region: CommerceAmazonRegion | null) => {
                              if (!region || region === draft.region) return;
                              setDraft({ ...draft, region, marketplace: '', refreshToken: '' });
                              credentialsEdited();
                            }}>
                            <SelectTrigger id="sp-region" className={integrationSelectTrigger}><SelectValue /></SelectTrigger>
                            <SelectContent>{amazonRegionOptions.map(({value,label}) => (
                              <SelectItem key={value} value={value}>{label}</SelectItem>
                            ))}</SelectContent>
                          </Select>
                        </div>
                      )}
                      <div className="grid min-w-0 gap-1.5">
                        <label className="font-medium" htmlFor="sp-refresh-token">Refresh Token</label>
                        <IntegrationSecretInput appearance="surface" id="sp-refresh-token" label="Refresh Token"
                          value={draft.refreshToken} saved={!needsToken} revealed={tokenReveal.revealed}
                          revealBusy={tokenReveal.busy} required={needsToken} disabled={!!busy}
                          placeholder={needsToken ? '输入卖家自授权令牌' : '已保存，留空保留'}
                          onToggleReveal={!secretChanged ? tokenReveal.toggle : undefined} onClearReveal={tokenReveal.clear}
                          onChange={(refreshToken) => { setDraft({ ...draft, refreshToken }); credentialsEdited(); }} />
                      </div>
                      <div className="grid min-w-0 gap-1.5">
                        <label className="font-medium" htmlFor="sp-marketplace">默认站点</label>
                        <Select items={markets.map((m) => ({ value:m.marketplaceId, label:m.name }))}
                          value={markets.some((m) => m.marketplaceId === draft.marketplace) ? draft.marketplace : null}
                          disabled={!!busy || !markets.length}
                          onValueChange={(marketplace: string | null) => {
                            if (marketplace) setDraft({ ...draft, marketplace });
                          }}>
                          <SelectTrigger id="sp-marketplace" className={integrationSelectTrigger}>
                            <SelectValue className="min-w-0 truncate" placeholder="验证连接后选择已参与站点" />
                          </SelectTrigger>
                          <SelectContent>{markets.map((mp) => (
                            <SelectItem key={mp.marketplaceId} value={mp.marketplaceId}>
                              {mp.name} ({mp.countryCode} · {mp.marketplaceId})
                            </SelectItem>
                          ))}</SelectContent>
                        </Select>
                        {markets.length > 0 && <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <span className="text-xs text-muted-foreground">已参与</span>
                          {markets.map((mp) => <Badge key={mp.marketplaceId} variant="secondary">{mp.name} · {mp.countryCode}</Badge>)}
                        </div>}
                      </div>
                      <label className="flex min-w-0 items-center gap-2">
                        <Checkbox checked={draft.makeDefault}
                          disabled={!!busy || selected?.id === config.defaultAuthorizationId || !config.configured}
                          onCheckedChange={(value: boolean) => setDraft({ ...draft, makeDefault: value })} />
                        设为默认授权
                      </label>
                      {testResult ? (
                        <Alert variant={testResult.state === 'verified' ? 'success' : 'destructive'}>
                          {testResult.state === 'verified' ? <CircleCheck /> : <CircleAlert />}
                          <AlertDescription>{testResult.message || (testResult.state === 'verified' ? '验证通过' : '验证失败')}</AlertDescription>
                        </Alert>
                      ) : selected && !secretChanged && !tokenChanged && (
                        <p className="text-xs text-muted-foreground">
                          {selected.lastError || (selected.lastCheckedAt
                            ? <>上次验证 <DateTimeText value={selected.lastCheckedAt} mode="full" /></>
                            : '暂无验证记录')}
                        </p>
                      )}
                    </WorkspaceTabPanel>
                  </WorkspaceTabs>
                </FramePanel>
              </Frame>
            )}
            {(error || secretReveal.revealError || tokenReveal.revealError) && (
              <Alert variant="destructive"><CircleAlert /><AlertDescription>
                {error || secretReveal.revealError || tokenReveal.revealError}
              </AlertDescription></Alert>
            )}
          </div>
          <AlertDialog open={leave !== null} onOpenChange={(value: boolean) => { if (!value) setLeave(null); }}>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>有未保存的更改</AlertDialogTitle>
                <AlertDialogDescription>
                  {!leave ? '关闭后会放弃本次所有未保存的更改。'
                    : replacingApp ? '切换后会放弃新的 LWA 应用凭据和当前授权的更改。'
                    : sharedDraftOnly ? '共享连接配置尚未保存。切换授权时是否保留本次修改？'
                    : '切换后会放弃当前授权的更改，共享连接配置将保留。'}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel
                  onClick={() => { if (sharedDraftOnly && leave) switchTo(leave); }}>
                  {sharedDraftOnly ? '保留并切换' : '保留并继续编辑'}
                </AlertDialogCancel>
                <AlertDialogAction variant="destructive" onClick={() => switchTo(leave ?? '', sharedDraftOnly)}>
                  {leave ? '放弃并切换' : '放弃并关闭'}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </Modal>
      )}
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
