import { Spinner } from '@/components/ui/spinner';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { CircleAlert, CircleCheck } from 'lucide-react';
import { Modal } from '@/components/common/Modal';
import { notify } from '@/components/common/notifications';
import { Alert, AlertDescription } from '@/components/reui/alert';
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame';
import { Button } from '@/components/ui/button';
import { DialogFooter } from '@/components/ui/dialog';
import { WorkspaceInput } from '@/components/common/WorkspaceField';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import {
  requestAccountOperation,
  type ApiContractError,
  type IntegrationCredential,
  type SocialInboxWebhookStatus,
  type ZernioIntegrationConfigurationResponse,
} from '@/services/http-client';
import {
  getLifecycleSummary,
  integrationStatuses,
  refreshIntegrationAfterWrite,
  setIntegrationEnabled,
} from '@/services/integrations/connection-state';
import { IntegrationCard, type IntegrationCardApp } from './IntegrationCard';
import { IntegrationBrand } from '@/components/common/IntegrationBrand';
import { IntegrationDialogIdentity, IntegrationSecretInput, integrationDialogFooter } from './integration-dialog-chrome';
import { chatChannelNames } from '@/config/chat-channels';
import { requestCredentialPassword } from '@/components/common/CredentialStepUpDialog';
import { getMemoryCacheScope, subscribeCacheScope } from '@/lib/query-client';

type Provider = 'zernio';
const credentialVisibilityMs = 30_000;

const resultMessages: Record<string, string> = {
  verified: '凭据验证通过。',
  invalid_key: '服务商拒绝了此 API Key。',
  insufficient_access: '这组凭据权限不足。',
  billing_required: '请先检查 Zernio 工作区的账单状态。',
  rate_limited: '请求过于频繁，请稍后再试。',
  unavailable: '暂时无法连接服务商。',
  not_configured: '请先填写 API Key。',
};

const apiErrorMessages: Record<string, string> = {
  credential_reauthentication_failed: '搞钱办登录密码验证失败。',
  credential_reauthentication_required: '请重新验证搞钱办登录密码。',
  too_many_attempts: '验证次数过多，请稍后重试。',
  invalid_key: '服务商拒绝了此 API Key，请检查后重试。',
  insufficient_access: '这组凭据权限不足。',
  billing_required: '请先检查 Zernio 工作区的账单状态。',
  provider_limit: '请求过于频繁，请稍后再试。',
  provider_unavailable: '暂时无法连接服务商，请稍后重试。',
  invalid_request: '输入格式有误（请检查签名密钥长度）。',
};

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
  const scope = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope);
  const [open, setOpen] = useState(canManage && initiallyOpen === true);
  const [toggleBusy, setToggleBusy] = useState(false);
  const [toggleError, setToggleError] = useState<string>();
  const snapshot = useSyncExternalStore(
    integrationStatuses.subscribe,
    integrationStatuses.getSnapshot,
  );
  const lifecycle = getLifecycleSummary(snapshot, provider);
  const configured = lifecycle ? lifecycle.configured : false;
  const isEnabled = lifecycle ? lifecycle.enabled : false;

  async function handleToggle(nextEnabled: boolean) {
    setToggleBusy(true);
    setToggleError(undefined);
    try {
      const revision = lifecycle?.revision;
      await setIntegrationEnabled(provider, nextEnabled, revision);
    } catch (error) {
      const code =
        error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
      setToggleError(
        code === 'integration_changed'
          ? '配置已在其他窗口更新，请刷新后重试'
          : code === 'integration_not_configured'
            ? '请先完成配置后再启用'
            : '状态更新失败，请稍后重试',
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
          key={scope}
          provider={provider}
          name={app.name ?? provider}
          close={() => setOpen(false)}
        />
      )}
    </>
  );
}

function ProviderConnectionDialog({
  provider,
  name,
  close,
}: {
  provider: Provider;
  name: string;
  close: () => void;
}) {
  const [config, setConfig] = useState<ZernioIntegrationConfigurationResponse>();
  const accountScope = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope);
  const [apiKey, setApiKey] = useState('');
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
  useLayoutEffect(() => {
    hideCredential();
    return clearReveal;
  }, [accountScope, config?.revision, hideCredential, clearReveal]);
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
  const [busy, setBusy] = useState<'test' | 'save'>();
  const [readError, setReadError] = useState(false);
  const [conflictStale, setConflictStale] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{
    ok: boolean;
    message: string;
  }>();
  const zernio = config;
  const loading = !config && !readError;
  // Saved credentials shown by the eye button never enter the editable draft.
  const replacingKey = Boolean(config?.hasApiKey && apiKey.trim());
  const keepWebhook = Boolean(config?.hasWebhookSecret && !replacingKey && !removeZernioWebhook);
  const snapshot = useSyncExternalStore(integrationStatuses.subscribe, integrationStatuses.getSnapshot);
  const zernioStatus = snapshot.zernio?.data;
  const authorizedAccounts = zernioStatus?.state === 'verified' ? zernioStatus.authorizedAccounts ?? [] : [];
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
    setReadError(false);
    void requestAccountOperation('zernioConfigurationRead', { signal })
      .then(
        (value: ZernioIntegrationConfigurationResponse) => {
          if (signal.aborted) return;
          setConfig(value);
          setConflictStale(false);
        },
      )
      .catch(() => {
        if (!signal.aborted) setReadError(true);
      });
    return () => controller.abort();
  }, [attempt, accountScope]);

  const canSubmit =
    secure &&
    !busy &&
    !conflictStale &&
    !!config &&
    Boolean(apiKey.trim() || config.hasApiKey);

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
    if (!secure || conflictStale || !config?.revision) return;
    const controller = new AbortController();
    revealRequest.current = controller;
    setRevealed({ credential, pending: true });
    try {
      const account_password = await requestCredentialPassword(controller.signal);
      if (controller.signal.aborted || accountScope !== getMemoryCacheScope()) return;
      if (!account_password) { hideCredential(); return; }
      const data = await requestAccountOperation('integrationCredentialReveal', {
        body: { credential, revision: config.revision, account_password },
        signal: controller.signal,
      });
      if (controller.signal.aborted || accountScope !== getMemoryCacheScope()) return;
      setRevealed({ credential, value: data.value });
      timeout.current = setTimeout(hideCredential, credentialVisibilityMs);
    } catch (reason: unknown) {
      if (controller.signal.aborted || accountScope !== getMemoryCacheScope()) return;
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
    return (
      <div className="integration-form-row">
        <label htmlFor={credential}>{label}</label>
        {!config ? <Skeleton className="h-8 w-full" /> : (
          <IntegrationSecretInput
            id={credential}
            label={label}
            appearance="surface"
            disabled={credential === 'zernio_webhook_secret' && removeZernioWebhook}
            value={draft}
            saved={saved && !conflictStale}
            placeholder={placeholder}
            revealed={active?.value}
            revealBusy={active?.pending}
            onToggleReveal={() => void toggleCredential(credential, draft)}
            onClearReveal={hideCredential}
            onCancelReveal={hideCredential}
            draftVisibility={{
              visible: Boolean(active && !active.pending),
              toggle: () => void toggleCredential(credential, draft),
            }}
            onChange={(value) => {
              if (!value) hideCredential();
              update(value);
              setResult(undefined);
            }}
          />
        )}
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
    const key = { apiKey: trimmedKey || undefined };
    try {
      if (mode === 'test') {
        const probe = await requestAccountOperation('zernioConfigurationTest', { body: key });
        if (accountScope !== getMemoryCacheScope()) return;
        setResult({
          ok: probe.state === 'verified',
          message: resultMessages[probe.state] ?? '无法验证连接。',
        });
      } else {
        const revision = config.revision ?? null;
        const next = await requestAccountOperation('zernioConfigurationUpdate', {
          body: {
            ...key,
            revision,
            webhookSecret: removeZernioWebhook ? null : trimmedSecret || undefined,
          },
        });
        if (accountScope !== getMemoryCacheScope()) return;
        setConfig(next);
        setApiKey('');
        setWebhookSecret('');
        setRemoveZernioWebhook(false);
        notify.success({ title: '已保存 Zernio 配置', scopeKey: accountScope });
        if (generation === integrationStatuses.getGeneration()) {
          void refreshIntegrationAfterWrite(provider);
          void refreshIntegrationAfterWrite('lifecycle');
        }
      }
    } catch (reason: unknown) {
      if (accountScope !== getMemoryCacheScope()) return;
      if (mode === 'save') notify.error({ title: '未能保存 Zernio 配置', scopeKey: accountScope });
      applyFailure(
        reason,
        mode === 'save' ? '未保存。请先测试连接，再检查配置。' : '暂时无法检测连接，请重试。',
      );
    } finally {
      setBusy(undefined);
    }
  }

  const footer = (
    <DialogFooter className={integrationDialogFooter}>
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
          title="测试不会改动已保存的配置"
          onClick={() => void submit('test')}
        >
          {busy === 'test' ? <><Spinner aria-hidden="true" />正在检测…</> : '测试连接'}
        </Button>
      </div>
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" disabled={!!busy} onClick={close}>关闭</Button>
        <Button type="button" size="sm" disabled={!canSubmit} onClick={() => void submit('save')}>
          {busy === 'save' ? <><Spinner aria-hidden="true" />正在保存…</> : '保存配置'}
        </Button>
      </div>
    </DialogFooter>
  );

  return (
    <Modal title={<IntegrationDialogIdentity id={provider} name={name} badge={config ? (!config.configured ? '未配置' : config.enabled ? '已配置' : '已停用') : undefined} />} close={close} dismissDisabled={!!busy} bodyLayout="flush" width="wide" footer={footer}>
      <div className="integration-form">
        {!secure ? (
          <Alert variant="warning">
            <CircleAlert aria-hidden="true" />
            <AlertDescription>请通过 HTTPS 打开后台，再输入凭据。</AlertDescription>
          </Alert>
        ) : null}
        <Frame spacing="sm">
          <FrameHeader>
            <FrameTitle>连接配置</FrameTitle>
          </FrameHeader>
          <FramePanel className="grid min-w-0 gap-3" aria-busy={loading || undefined} aria-label={loading ? '正在读取配置' : undefined}>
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
            ) : (
              <fieldset disabled={!config || !secure || !!busy} className="grid gap-3">
                {credentialField(
                  'zernio_api_key',
                  'API Key',
                  apiKey,
                  Boolean(config?.hasApiKey),
                  config?.hasApiKey ? '已保存，留空则保留' : '输入 API Key',
                  (value) => {
                    if (value.trim()) {
                      if (revealed?.credential === 'zernio_webhook_secret') hideCredential();
                      setRemoveZernioWebhook(false);
                    }
                    setApiKey(value);
                  },
                )}
                {replacingKey && (
                  <Alert variant="warning">
                    <CircleAlert aria-hidden="true" />
                    <AlertDescription>
                      如果新 API Key 与原值不同，保存后将清除原收件账号绑定、渠道设置和 Webhook 签名密钥。如需继续接收推送，请填写新签名密钥。
                    </AlertDescription>
                  </Alert>
                )}
                <div className="integration-form-row">
                  <label htmlFor="zernio-webhook">Webhook 地址</label>
                  {zernio ? (
                    <WorkspaceInput id="zernio-webhook" type="url" appearance="surface" className="h-8 px-2.5"
                      readOnly value={zernio.webhookUrl ?? ''} title={zernio.webhookUrl ?? ''} onFocus={event => event.currentTarget.select()} />
                  ) : <Skeleton className="h-8 w-full" />}
                </div>
                {credentialField(
                  'zernio_webhook_secret',
                  'Webhook 签名密钥',
                  webhookSecret,
                  keepWebhook,
                  keepWebhook ? '已保存，留空则保留' : removeZernioWebhook ? '保存时将停用 Webhook' : '填写 Zernio v2 Webhook 密钥',
                  setWebhookSecret,
                )}
                {zernio?.hasWebhookSecret && !replacingKey && (
                  <>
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
                    <label className="flex items-center justify-between gap-2">
                      保存时停用 Webhook
                      <Switch checked={removeZernioWebhook} aria-label="保存时停用 Zernio Webhook" onCheckedChange={(value: boolean) => {
                        hideCredential();
                        setRemoveZernioWebhook(value);
                      }} />
                    </label>
                  </>
                )}
              </fieldset>
            )}
          </FramePanel>
        </Frame>
        {!replacingKey && authorizedAccounts.length > 0 && (
          <Frame spacing="sm">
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
