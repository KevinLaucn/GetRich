import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { CircleAlert, CircleCheck, Eye, EyeOff } from 'lucide-react';
import { Modal } from '@/components/common/Modal';
import { Alert, AlertDescription } from '@/components/reui/alert';
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import {
  requestAccountOperation,
  type ApiContractError,
  type IntegrationCredential,
  type SocialInboxWebhookStatus,
  type IntegrationWebhookState,
  type NylasIntegrationConfigurationResponse,
  type ZernioIntegrationConfigurationResponse,
} from '@/services/http-client';
import {
  getLifecycleSummary,
  integrationStatuses,
  setIntegrationEnabled,
} from '@/services/integrations/connection-state';
import { IntegrationCard, type IntegrationCardApp } from './IntegrationCard';
import { IntegrationBrand } from './IntegrationBrand';
import { IntegrationDialogIdentity, integrationDialogFooter } from './integration-dialog-chrome';
import { chatChannelNames } from '@/config/chat-channels';

type Provider = 'nylas' | 'zernio';
const credentialVisibilityMs = 30_000;

const callbackLabels = {
  registered: '已登记',
  not_registered: '尚未在 Nylas 登记',
  unknown: '尚未核实',
};

const resultMessages: Record<string, string> = {
  verified: '凭据验证通过。',
  invalid_key: '服务商拒绝了此 API Key。',
  application_mismatch: 'API Key 与应用 ID 不匹配。',
  insufficient_access: '这组凭据权限不足。',
  billing_required: '请先检查 Zernio 工作区的账单状态。',
  rate_limited: '请求过于频繁，请稍后重试。',
  unavailable: '暂时无法连接服务商。',
  not_configured: '请先填写 API Key。',
};

const apiErrorMessages: Record<string, string> = {
  invalid_key: '服务商拒绝了此 API Key，请检查后重试。',
  application_mismatch: 'API Key 与应用 ID 或数据区域不匹配。',
  insufficient_access: '这组凭据权限不足。',
  billing_required: '请先检查 Zernio 工作区的账单状态。',
  provider_limit: '请求过于频繁，请稍后重试。',
  provider_unavailable: '暂时无法连接服务商，请稍后重试。',
  mail_tracking_unavailable: '请先配置邮件跟踪域名。',
  mail_webhook_unavailable: 'Webhook 接收尚未启用。',
  mail_sync_unavailable: '邮件同步尚未启用。',
  integration_busy: '正在进行邮箱授权操作，请稍后再试。',
  invalid_request: '输入格式有误（请检查应用 ID、目标 ID 或长度不少于 16 位的签名密钥）。',
};

const webhookStateLabels: Record<IntegrationWebhookState, string> = {
  disabled: '未开启接收',
  pending_secret: '待配置签名密钥（可完成 GET challenge，暂不接收事件）',
  enabled: '已启用验签接收',
};

const mailSwitches = [
  ['webhookEnabled', '接收 Nylas Webhook'],
  ['syncEnabled', '后台增量同步'],
  ['trackingEnabled', '邮件打开跟踪'],
] as const;

export function ProviderConnectionCard({
  provider,
  app,
  canManage,
  statusDetail,
  initiallyOpen,
}: {
  provider: Provider;
  app: IntegrationCardApp;
  canManage: boolean;
  statusDetail?: string;
  initiallyOpen?: boolean;
}) {
  const [open, setOpen] = useState(canManage && initiallyOpen === true);
  const [toggleBusy, setToggleBusy] = useState(false);
  const [toggleError, setToggleError] = useState<string>();
  const snapshot = useSyncExternalStore(
    integrationStatuses.subscribe,
    integrationStatuses.getSnapshot,
  );
  const nylasData = provider === 'nylas' ? snapshot.nylas?.data : undefined;
  const lifecycle = getLifecycleSummary(snapshot, provider);
  const configured = lifecycle
    ? lifecycle.configured
    : provider === 'nylas'
      ? Boolean(nylasData?.configured)
      : false;
  const isEnabled = lifecycle
    ? lifecycle.enabled
    : Boolean(nylasData?.configured && nylasData.enabled !== false);

  async function handleToggle(nextEnabled: boolean) {
    setToggleBusy(true);
    setToggleError(undefined);
    try {
      const revision = lifecycle?.revision ?? (provider === 'nylas' ? nylasData?.revision : undefined);
      await setIntegrationEnabled(provider, nextEnabled, revision);
    } catch (error) {
      const code =
        error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
      setToggleError(
        code === 'integration_changed'
          ? '配置已在其他窗口更新，请刷新后重试'
          : code === 'integration_not_configured'
            ? '请先完成配置后再启用'
            : '切换启停状态失败，请重试',
      );
    } finally {
      setToggleBusy(false);
    }
  }

  return (
    <>
      <IntegrationCard
        app={app}
        statusDetail={statusDetail}
        connectionControls={
          canManage ? (
            <>
              <Button type="button" variant="outline" size="sm" onClick={() => setOpen(true)}>
                配置
              </Button>
              {configured ? (
                <Switch
                  checked={isEnabled}
                  disabled={toggleBusy}
                  onCheckedChange={handleToggle}
                  aria-label={`启用 ${app.name ?? provider}`}
                />
              ) : null}
              {toggleError ? (
                <small role="alert" className="text-destructive">
                  {toggleError}
                </small>
              ) : null}
            </>
          ) : (
            <small className="text-muted-foreground">仅真实模式下的管理员可配置</small>
          )
        }
      />
      {canManage && open && (
        <ProviderConnectionDialog
          provider={provider}
          name={app.name ?? provider}
          purpose={app.purpose}
          close={() => setOpen(false)}
        />
      )}
    </>
  );
}

function ProviderConnectionDialog({
  provider,
  name,
  purpose,
  close,
}: {
  provider: Provider;
  name: string;
  purpose?: string;
  close: () => void;
}) {
  const isNylas = provider === 'nylas';
  const [config, setConfig] = useState<
    NylasIntegrationConfigurationResponse | ZernioIntegrationConfigurationResponse
  >();
  const [apiKey, setApiKey] = useState('');
  const [applicationId, setApplicationId] = useState('');
  const [region, setRegion] = useState<'us' | 'eu'>('us');
  const [webhookSecret, setWebhookSecret] = useState('');
  const [removeZernioWebhook, setRemoveZernioWebhook] = useState(false);
  const [deliveryAttempt, setDeliveryAttempt] = useState(0);
  const [delivery, setDelivery] = useState<SocialInboxWebhookStatus | null>();
  const [revealed, setRevealed] = useState<{
    credential: IntegrationCredential;
    value?: string;
    pending?: boolean;
  }>();
  const revealRequest = useRef<AbortController | null>(null);
  const timeout = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearReveal = useCallback(() => {
    revealRequest.current?.abort();
    revealRequest.current = null;
    if (timeout.current !== null) clearTimeout(timeout.current);
    timeout.current = null;
  }, []);
  const hideCredential = useCallback(() => {
    clearReveal();
    setRevealed(undefined);
  }, [clearReveal]);
  useEffect(() => {
    function onVisibilityChange() {
      if (document.hidden) hideCredential();
    }
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      clearReveal();
    };
  }, [clearReveal, hideCredential]);
  const [webhookDestinationId, setWebhookDestinationId] = useState('');
  const [flags, setFlags] = useState({
    webhookEnabled: false,
    syncEnabled: false,
    trackingEnabled: false,
  });
  const [busy, setBusy] = useState<'test' | 'save' | 'disable'>();
  const [readError, setReadError] = useState(false);
  const [conflictStale, setConflictStale] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{
    ok: boolean;
    message: string;
    callback?: keyof typeof callbackLabels;
  }>();
  const nylas = config && 'callbackUrl' in config ? config : undefined;
  const zernio = !isNylas ? config as ZernioIntegrationConfigurationResponse | undefined : undefined;
  const snapshot = useSyncExternalStore(integrationStatuses.subscribe, integrationStatuses.getSnapshot);
  const zernioStatus = snapshot.zernio?.data;
  const authorizedAccounts = !isNylas && zernioStatus?.state === 'verified' ? zernioStatus.authorizedAccounts ?? [] : [];
  const secure = globalThis.isSecureContext === true;
  useEffect(() => {
    if (!zernio?.hasWebhookSecret) {
      setDelivery(undefined);
      return;
    }
    const request = new AbortController();
    setDelivery(undefined);
    void requestAccountOperation('socialInboxWebhookStatusRead', { signal: request.signal }).then(
      (value) => { if (!request.signal.aborted) setDelivery(value); },
      () => { if (!request.signal.aborted) setDelivery(null); },
    );
    return () => request.abort();
  }, [zernio?.hasWebhookSecret, zernio?.revision, deliveryAttempt]);
  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    const read = isNylas
      ? requestAccountOperation('nylasConfigurationRead', { signal })
      : requestAccountOperation('zernioConfigurationRead', { signal });
    void read
      .then(
        (value: NylasIntegrationConfigurationResponse | ZernioIntegrationConfigurationResponse) => {
          if (signal.aborted) return;
          setConfig(value);
          setConflictStale(false);
          if ('callbackUrl' in value) {
            setApplicationId(value.applicationId ?? '');
            setRegion(value.region === 'eu' ? 'eu' : 'us');
            setWebhookDestinationId(value.webhookDestinationId ?? '');
            setFlags({
              webhookEnabled: value.webhookEnabled === true,
              syncEnabled: value.syncEnabled === true,
              trackingEnabled: value.trackingEnabled === true,
            });
          }
        },
      )
      .catch(() => {
        if (!signal.aborted) setReadError(true);
      });
    return () => controller.abort();
  }, [isNylas, attempt]);

  const sameScope =
    !isNylas ||
    (Boolean(nylas?.configured) &&
      applicationId.trim() === (nylas?.applicationId ?? '') &&
      region === (nylas?.region ?? 'us'));

  const canSubmit =
    secure &&
    !busy &&
    !conflictStale &&
    !!config &&
    Boolean(apiKey.trim() || (config.hasApiKey && sameScope)) &&
    (!isNylas || !!applicationId.trim());

  function updateScope(nextAppId: string, nextRegion: 'us' | 'eu') {
    hideCredential();
    const wasSameScope =
      Boolean(nylas?.configured) &&
      applicationId.trim() === (nylas?.applicationId ?? '') &&
      region === (nylas?.region ?? 'us');
    const willBeSameScope =
      Boolean(nylas?.configured) &&
      nextAppId.trim() === (nylas?.applicationId ?? '') &&
      nextRegion === (nylas?.region ?? 'us');
    setApplicationId(nextAppId);
    setRegion(nextRegion);
    setResult(undefined);
    if (wasSameScope && !willBeSameScope) {
      setWebhookDestinationId('');
      setWebhookSecret('');
      setFlags((previous) => ({ ...previous, webhookEnabled: false }));
    }
  }

  const activeFlags = nylas
    ? {
        disableWebhook: nylas.webhookEnabled === true && !flags.webhookEnabled,
        disableSync: nylas.syncEnabled === true && !flags.syncEnabled,
        disableTracking: nylas.trackingEnabled === true && !flags.trackingEnabled,
      }
    : undefined;
  const hasAnyActiveRuntime = Boolean(
    nylas?.configured && (nylas.webhookEnabled || nylas.syncEnabled || nylas.trackingEnabled),
  );
  const hasPendingTurnOff = Boolean(
    activeFlags && (activeFlags.disableWebhook || activeFlags.disableSync || activeFlags.disableTracking),
  );
  const canDisableRuntime = secure && !busy && !conflictStale && Boolean(nylas?.revision) && hasAnyActiveRuntime;

  function applyFailure(reason: unknown, fallbackMessage: string) {
    const err = reason as Partial<ApiContractError> | undefined;
    if (err?.status === 409 && err?.code === 'integration_changed') {
      setConflictStale(true);
      setResult({
        ok: false,
        message: '配置已在其他窗口更新，请重新加载后再试。',
      });
      return;
    }
    const mapped = err?.code && Object.hasOwn(apiErrorMessages, err.code) ? apiErrorMessages[err.code] : undefined;
    setResult({ ok: false, message: mapped ?? fallbackMessage });
  }

  async function toggleCredential(credential: IntegrationCredential, draft: string) {
    if (revealed?.credential === credential) {
      hideCredential();
      return;
    }
    hideCredential();
    if (draft) {
      setRevealed({ credential });
      timeout.current = setTimeout(hideCredential, credentialVisibilityMs);
      return;
    }
    if (!secure || !sameScope || conflictStale || !config?.revision) return;
    const controller = new AbortController();
    revealRequest.current = controller;
    setRevealed({ credential, pending: true });
    try {
      const data = await requestAccountOperation('integrationCredentialReveal', {
        body: { credential, revision: config.revision },
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      setRevealed({ credential, value: data.value });
      timeout.current = setTimeout(hideCredential, credentialVisibilityMs);
    } catch (reason: unknown) {
      if (controller.signal.aborted) return;
      hideCredential();
      applyFailure(reason, '无法显示已保存的密钥，请重新加载配置后重试。');
    }
  }

  function credentialField(
    credential: IntegrationCredential,
    label: string,
    draft: string,
    saved: boolean,
    placeholder: string,
    update: (value: string) => void,
  ) {
    const active = revealed?.credential === credential ? revealed : undefined;
    const visible = Boolean(active && !active.pending);
    return (
      <div className="grid gap-1">
        <label htmlFor={credential}>{label}</label>
        <InputGroup>
          <InputGroupInput
            id={credential}
            type={visible ? 'text' : 'password'}
            autoComplete="new-password"
            spellCheck={false}
            value={active?.value ?? draft}
            readOnly={active?.value !== undefined}
            placeholder={placeholder}
            onChange={(event: React.ChangeEvent<HTMLInputElement>) => {
              if (active?.pending) hideCredential();
              update(event.target.value);
              setResult(undefined);
            }}
          />
          <InputGroupAddon align="inline-end">
            <InputGroupButton
              size="icon-xs"
              aria-label={active ? `隐藏${label}` : `显示${label}`}
              aria-pressed={visible}
              aria-busy={active?.pending}
              disabled={!active && !draft && (!saved || conflictStale)}
              onClick={() => void toggleCredential(credential, draft)}
            >
              {active ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
            </InputGroupButton>
          </InputGroupAddon>
        </InputGroup>
      </div>
    );
  }

  async function submit(mode: 'test' | 'save') {
    if (!canSubmit || !config) return;
    hideCredential();
    const generation = integrationStatuses.getGeneration();
    setBusy(mode);
    setResult(undefined);
    const trimmedKey = apiKey.trim();
    const trimmedSecret = webhookSecret.trim();
    const trimmedDest = webhookDestinationId.trim();
    const initialDest = (nylas?.webhookDestinationId ?? '').trim();
    const destPayload =
      mode === 'test' || !sameScope
        ? trimmedDest || null
        : trimmedDest
          ? trimmedDest
          : initialDest
            ? null
            : undefined;
    const key = { apiKey: trimmedKey || undefined };
    const mailDraft = {
      ...key,
      applicationId: applicationId.trim(),
      region,
      webhookSecret: trimmedSecret || undefined,
      webhookDestinationId: destPayload,
      ...flags,
    };
    try {
      if (mode === 'test') {
        const probe = isNylas
          ? await requestAccountOperation('nylasConfigurationTest', { body: mailDraft })
          : await requestAccountOperation('zernioConfigurationTest', { body: key });
        setResult({
          ok: probe.state === 'verified',
          message: resultMessages[probe.state] ?? '无法验证连接。',
          callback: 'callbackState' in probe ? probe.callbackState : undefined,
        });
        if (
          isNylas &&
          sameScope &&
          !trimmedKey &&
          probe.state === 'verified' &&
          'callbackState' in probe &&
          nylas &&
          probe.callbackState !== nylas.callbackState &&
          generation === integrationStatuses.getGeneration()
        ) {
          void integrationStatuses.refresh(provider, { force: true });
          void integrationStatuses.refresh('lifecycle', { force: true });
        }
      } else {
        const revision = config.revision ?? null;
        if (isNylas) {
          const next = await requestAccountOperation('nylasConfigurationUpdate', {
            body: { ...mailDraft, revision },
          });
          setConfig(next);
          setWebhookDestinationId(next.webhookDestinationId ?? '');
          setFlags({
            webhookEnabled: next.webhookEnabled === true,
            syncEnabled: next.syncEnabled === true,
            trackingEnabled: next.trackingEnabled === true,
          });
        } else {
          const next = await requestAccountOperation('zernioConfigurationUpdate', {
            body: {
              ...key, revision,
              webhookSecret: removeZernioWebhook ? null : trimmedSecret || undefined,
            },
          });
          setConfig(next);
        }
        setApiKey('');
        setWebhookSecret('');
        setRemoveZernioWebhook(false);
        setResult({ ok: true, message: '已保存配置。' });
        if (generation === integrationStatuses.getGeneration()) {
          void integrationStatuses.refresh(provider, { force: true });
          void integrationStatuses.refresh('lifecycle', { force: true });
        }
      }
    } catch (reason: unknown) {
      applyFailure(
        reason,
        mode === 'save' ? '未保存。请先测试连接，再检查配置。' : '暂时无法检测连接，请重试。',
      );
    } finally {
      setBusy(undefined);
    }
  }

  async function disableRuntimeSwitches() {
    if (!canDisableRuntime || !nylas?.revision) return;
    hideCredential();
    const generation = integrationStatuses.getGeneration();
    setBusy('disable');
    setResult(undefined);
    try {
      const next = await requestAccountOperation('nylasConfigurationDisable', {
        body: {
          revision: nylas.revision,
          disableWebhook: hasPendingTurnOff ? activeFlags?.disableWebhook : nylas.webhookEnabled,
          disableSync: hasPendingTurnOff ? activeFlags?.disableSync : nylas.syncEnabled,
          disableTracking: hasPendingTurnOff ? activeFlags?.disableTracking : nylas.trackingEnabled,
        },
      });
      setConfig(next);
      setFlags({
        webhookEnabled: next.webhookEnabled === true,
        syncEnabled: next.syncEnabled === true,
        trackingEnabled: next.trackingEnabled === true,
      });
      setResult({ ok: true, message: '已停用对应运行开关（无需连接 Nylas）。' });
      if (generation === integrationStatuses.getGeneration()) {
        void integrationStatuses.refresh(provider, { force: true });
        void integrationStatuses.refresh('lifecycle', { force: true });
      }
    } catch (reason: unknown) {
      applyFailure(reason, '停用运行开关失败，请重试。');
    } finally {
      setBusy(undefined);
    }
  }

  const footer = (
    <footer className={integrationDialogFooter}>
      <small className="text-muted-foreground">测试不会改动已保存的配置。</small>
        <div className="flex flex-wrap justify-end gap-2">
          {conflictStale ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!!busy}
              onClick={() => {
                setResult(undefined);
                setConflictStale(false);
                setConfig(undefined);
                setAttempt((current) => current + 1);
              }}
            >
              重新加载配置
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!canSubmit}
            onClick={() => void submit('test')}
          >
            {busy === 'test' ? '正在检测…' : '测试连接'}
          </Button>
          <Button type="button" size="sm" disabled={!canSubmit} onClick={() => void submit('save')}>
            {busy === 'save' ? '正在保存…' : '保存配置'}
          </Button>
        </div>
    </footer>
  );

  return (
    <Modal title={`配置 ${name}`} close={close} headerVariant="gradient" width="wide" footer={footer}>
      <div className="grid gap-4 px-5 py-4">
        <IntegrationDialogIdentity id={provider} name={name} purpose={purpose} />
        {!secure ? (
          <Alert variant="warning">
            <CircleAlert aria-hidden="true" />
            <AlertDescription>请通过 HTTPS 打开后台，再输入凭据。</AlertDescription>
          </Alert>
        ) : null}
        <Frame>
          <FrameHeader>
            <FrameTitle>连接配置</FrameTitle>
          </FrameHeader>
          <FramePanel className="grid gap-3">
            {readError ? (
              <>
                <p role="alert">无法读取配置。</p>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setReadError(false);
                    setAttempt((current) => current + 1);
                  }}
                >
                  重试
                </Button>
              </>
            ) : !config ? (
              <div className="grid gap-3" aria-busy="true" aria-label="正在读取配置">
                {Array.from({ length: isNylas ? 7 : 1 }, (_, index) => (
                  <Skeleton key={index} className="h-8" />
                ))}
              </div>
            ) : (
              <fieldset disabled={!secure || !!busy} className="grid gap-3">
                {isNylas ? (
                  <>
                    <label className="grid gap-1">
                      应用 ID
                      <Input
                        type="text"
                        value={applicationId}
                        onChange={(event: React.ChangeEvent<HTMLInputElement>) => {
                          updateScope(event.target.value, region);
                        }}
                      />
                    </label>
                    <div className="flex flex-wrap items-center gap-2">
                      <span>数据区域</span>
                      {(['us', 'eu'] as const).map((item) => (
                        <Button
                          key={item}
                          type="button"
                          size="sm"
                          variant={region === item ? 'default' : 'outline'}
                          aria-pressed={region === item}
                          onClick={() => {
                            updateScope(applicationId, item);
                          }}
                        >
                          {item === 'us' ? '美国' : '欧洲'}
                        </Button>
                      ))}
                    </div>
                  </>
                ) : null}
                {credentialField(
                  isNylas ? 'nylas_api_key' : 'zernio_api_key',
                  'API Key',
                  apiKey,
                  config.hasApiKey && sameScope,
                  config.hasApiKey && sameScope
                    ? '已保存，留空则保留'
                    : isNylas && nylas?.configured && !sameScope
                      ? '切换应用或区域后请填写新 API Key'
                      : '输入 API Key',
                  setApiKey,
                )}
                {nylas ? (
                  <>
                    <label className="grid gap-1">
                      OAuth 回调地址
                      <Input type="url" readOnly value={nylas.callbackUrl} />
                    </label>
                    <small className="text-muted-foreground" role="status">
                      回调状态：{callbackLabels[result?.callback ?? nylas.callbackState]}
                    </small>
                    <label className="grid gap-1">
                      Webhook 地址
                      <Input type="url" readOnly value={nylas.webhookUrl} />
                    </label>
                    <small className="text-muted-foreground" role="status">
                      Webhook 状态：{webhookStateLabels[nylas.webhookState]}
                    </small>
                    {credentialField(
                      'nylas_webhook_secret',
                      'Webhook 签名密钥',
                      webhookSecret,
                      nylas.hasWebhookSecret && sameScope,
                      nylas.hasWebhookSecret && sameScope
                        ? '已保存，留空则保留'
                        : '不启用 Webhook 时可留空',
                      setWebhookSecret,
                    )}
                    {flags.webhookEnabled &&
                    !(nylas.hasWebhookSecret && sameScope) &&
                    !webhookSecret.trim() ? (
                      <small className="text-muted-foreground">
                        尚未填写签名密钥：保存后仅可完成 GET challenge 验证，配置有效 Secret 后才会接收事件。
                      </small>
                    ) : null}
                    <label className="grid gap-1">
                      Webhook 目标 ID
                      <Input
                        type="text"
                        placeholder="留空则不绑定目标 ID"
                        value={webhookDestinationId}
                        onChange={(event: React.ChangeEvent<HTMLInputElement>) => {
                          setWebhookDestinationId(event.target.value);
                          setResult(undefined);
                        }}
                      />
                    </label>
                    {mailSwitches.map(([key, label]) => (
                      <label key={key} className="flex items-center justify-between gap-2">
                        {label}
                        <Switch
                          checked={flags[key]}
                          aria-label={label}
                          disabled={
                            key === 'trackingEnabled' && !nylas.trackingAvailable && !flags[key]
                          }
                          onCheckedChange={(checked: boolean) => {
                            setFlags((previous) => ({ ...previous, [key]: checked }));
                            setResult(undefined);
                          }}
                        />
                      </label>
                    ))}
                    {hasAnyActiveRuntime ? (
                      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                        <small className="text-muted-foreground">
                          停用开关不校验第三方连接，可直接生效。
                        </small>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={!canDisableRuntime}
                          onClick={() => void disableRuntimeSwitches()}
                        >
                          {busy === 'disable'
                            ? '正在停用…'
                            : hasPendingTurnOff
                              ? '停用已关闭的开关'
                              : '全部停用'}
                        </Button>
                      </div>
                    ) : null}
                  </>
                ) : zernio ? (
                  <>
                    <label className="grid gap-1">
                      Webhook 地址
                      <Input type="url" readOnly value={zernio.webhookUrl ?? ''} />
                    </label>
                    {credentialField('zernio_webhook_secret', 'Webhook 签名密钥', webhookSecret,
                      zernio.hasWebhookSecret && !apiKey.trim() && !removeZernioWebhook,
                      zernio.hasWebhookSecret ? '已保存，留空则保留' : '填写 Zernio v2 Webhook 密钥',
                      setWebhookSecret,
                    )}
                    {zernio.hasWebhookSecret && (
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <small role="status" className="text-muted-foreground">
                          {delivery === null ? '暂时无法核实投递'
                            : delivery?.lastEventAt ? '已收到真实消息事件'
                              : delivery?.lastTestAt ? '测试投递已通过'
                                : delivery ? '密钥已保存，等待首次投递' : '正在读取投递状态'}
                        </small>
                        <Button type="button" size="sm" variant="outline" onClick={() => setDeliveryAttempt((n) => n + 1)}>
                          刷新投递状态
                        </Button>
                      </div>
                    )}
                    {zernio.hasWebhookSecret && (
                      <label className="flex items-center justify-between gap-2">
                        保存时停用 Webhook
                        <Switch checked={removeZernioWebhook} aria-label="保存时停用 Zernio Webhook" onCheckedChange={(value: boolean) => {
                          hideCredential();
                          setRemoveZernioWebhook(value);
                        }} />
                      </label>
                    )}
                  </>
                ) : null}
              </fieldset>
            )}
          </FramePanel>
        </Frame>
        {!isNylas && authorizedAccounts.length > 0 && (
          <Frame>
            <FrameHeader><FrameTitle>已授权账号</FrameTitle></FrameHeader>
            <FramePanel className="divide-y divide-border">
              {authorizedAccounts.map(({ platform, label }, index) => (
                <div key={`${platform}:${label}:${index}`} className="flex min-w-0 items-center gap-2 py-2">
                  <IntegrationBrand id={platform} compact />
                  <span className="min-w-0 flex-1 truncate" title={label}>{label}</span>
                  <small className="text-muted-foreground">{chatChannelNames[platform as keyof typeof chatChannelNames] ?? platform}</small>
                </div>
              ))}
            </FramePanel>
          </Frame>
        )}
        {result && (
          <Alert
            variant={result.ok ? 'success' : 'destructive'}
            role={result.ok ? 'status' : 'alert'}
          >
            {result.ok ? <CircleCheck aria-hidden="true" /> : <CircleAlert aria-hidden="true" />}
            <AlertDescription>{result.message}</AlertDescription>
          </Alert>
        )}

      </div>
    </Modal>
  );
}
