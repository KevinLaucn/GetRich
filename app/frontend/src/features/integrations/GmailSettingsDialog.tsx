import { Spinner } from '@/components/ui/spinner';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Check, ChevronDown, CircleAlert, CircleCheck, Copy } from 'lucide-react';
import { Modal } from '@/components/common/Modal';
import { notify } from '@/components/common/notifications';
import { Alert, AlertDescription } from '@/components/reui/alert';
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame';
import { Button } from '@/components/ui/button';
import { WorkspaceInput } from '@/components/common/WorkspaceField';
import { DialogFooter } from '@/components/ui/dialog';
import {
  AnimatedCollapsibleContent,
  Collapsible,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import { getMemoryCacheScope, subscribeCacheScope } from '@/lib/query-client';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from '@/components/ui/input-group';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import {
  type GmailIntegrationConfigurationResponse,
  type GmailIntegrationTestResponse,
} from '@/services/http-client';
import { readGmailConfig, saveGmailConfig, testGmailConfig } from '@/services/integrations/mail';
import { refreshIntegrationAfterWrite } from '@/services/integrations/connection-state';
import {
  IntegrationDialogIdentity,
  IntegrationPermissions,
  IntegrationScopeGrid,
  IntegrationSecretInput,
  integrationDialogFooter,
  integrationInputGroup,
} from './integration-dialog-chrome';
import type { IntegrationCardApp } from './IntegrationCard';

import { useCredentialReveal } from './useCredentialReveal';

const googleScopeName = (key: string) => key.replace(/^https:\/\/www\.googleapis\.com\/auth\//, '');

interface GmailDialogProps {
  app: IntegrationCardApp;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved?: (config: GmailIntegrationConfigurationResponse) => void;
}

export function GmailSettingsDialog({ open, ...props }: GmailDialogProps) {
  const scope = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope);
  return open ? <GmailConfiguration key={scope} {...props} /> : null;
}

function GmailConfiguration({ app, onOpenChange, onSaved }: Omit<GmailDialogProps, 'open'>) {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [config, setConfig] = useState<GmailIntegrationConfigurationResponse | null>(null);
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const sameClient = Boolean(config?.clientId && config.clientId === clientId.trim());
  const canReuseSecret = sameClient && Boolean(config?.hasClientSecret);
  const secretReveal = useCredentialReveal(
    'gmail_client_secret',
    config?.revision,
    !loading && canReuseSecret,
  );
  const [pubsubProjectId, setPubsubProjectId] = useState('');
  const [pubsubTopic, setPubsubTopic] = useState('');
  const [pubsubSubscription, setPubsubSubscription] = useState('');
  const [pubsubAudience, setPubsubAudience] = useState('');
  const [pubsubServiceAccountEmail, setPubsubServiceAccountEmail] = useState('');
  const [pubsubEnabled, setPubsubEnabled] = useState(false);
  const [syncEnabled, setSyncEnabled] = useState(true);
  const [copiedField, setCopiedField] = useState<'callback' | 'webhook' | null>(null);
  const [testResult, setTestResult] = useState<GmailIntegrationTestResponse | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [showPush, setShowPush] = useState(false);
  const activeRequest = useRef(0);
  const secure = globalThis.isSecureContext === true;
  const busy = saving || testing;
  const disabled = !secure || !config || loading || busy;
  const syncChanged = !!config && syncEnabled !== config.syncEnabled;
  const canSubmit = !disabled && Boolean(clientId.trim() && (canReuseSecret || clientSecret.trim()));
  const scope = secretReveal.accountScope;

  useEffect(() => {
    let cancelled = false;
    readGmailConfig()
      .then((res) => {
        if (cancelled) return;
        setConfig(res);
        setClientId(res.clientId ?? '');
        setPubsubProjectId(res.pubsubProjectId ?? '');
        setPubsubTopic(res.pubsubTopic ?? '');
        setPubsubSubscription(res.pubsubSubscription ?? '');
        setPubsubAudience(res.pubsubAudience ?? res.pubsubWebhookUrl);
        setPubsubServiceAccountEmail(res.pubsubServiceAccountEmail ?? '');
        setPubsubEnabled(res.pubsubEnabled);
        setSyncEnabled(res.syncEnabled);
      })
      .catch(() => {
        if (!cancelled) setErrorMsg('无法加载 Gmail 集成配置。');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      activeRequest.current++;
    };
  }, []);

  async function handleCopy(kind: 'callback' | 'webhook', text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedField(kind);
      window.setTimeout(() => setCopiedField(null), 2000);
    } catch {
      setErrorMsg('无法写入剪贴板，请手动复制。');
    }
  }

  async function handleTest() {
    if (!canSubmit || syncChanged) return;
    const request = ++activeRequest.current;
    secretReveal.clear();
    setTesting(true);
    setErrorMsg(null);
    setTestResult(null);
    try {
      const res = await testGmailConfig({
        revision: config?.revision ?? null,
        clientId: clientId.trim(),
        clientSecret: clientSecret.trim() || undefined,
        pubsubProjectId: pubsubProjectId.trim(),
        pubsubTopic: pubsubTopic.trim(),
        pubsubSubscription: pubsubSubscription.trim(),
        pubsubAudience: pubsubAudience.trim(),
        pubsubServiceAccountEmail: pubsubServiceAccountEmail.trim(),
        pubsubEnabled,
      });
      if (activeRequest.current === request && scope === getMemoryCacheScope()) setTestResult(res);
    } catch {
      if (activeRequest.current === request) setErrorMsg('配置校验请求失败，请检查输入格式。');
    } finally {
      if (activeRequest.current === request) setTesting(false);
    }
  }

  async function handleSave() {
    if (!canSubmit) return;
    const request = ++activeRequest.current;
    secretReveal.clear();
    setSaving(true);
    setErrorMsg(null);
    try {
      const res = await saveGmailConfig({
        revision: config?.revision ?? null,
        clientId: clientId.trim(),
        clientSecret: clientSecret.trim() || undefined,
        pubsubProjectId: pubsubProjectId.trim() || null,
        pubsubTopic: pubsubTopic.trim() || null,
        pubsubSubscription: pubsubSubscription.trim() || null,
        pubsubAudience: pubsubAudience.trim() || null,
        pubsubServiceAccountEmail: pubsubServiceAccountEmail.trim() || null,
        pubsubEnabled,
        syncEnabled,
        trackingEnabled: config?.trackingEnabled ?? true,
      });
      if (scope !== getMemoryCacheScope() || activeRequest.current !== request) return;
      setConfig(res);
      setClientSecret('');
      setPubsubEnabled(res.pubsubEnabled);
      setPubsubAudience(res.pubsubAudience ?? res.pubsubWebhookUrl);
      secretReveal.clear();
      await refreshIntegrationAfterWrite('gmail');
      if (scope !== getMemoryCacheScope() || activeRequest.current !== request) return;
      onSaved?.(res);
      if (pubsubEnabled && !res.pubsubEnabled) {
        notify.warning({ title: 'Gmail 配置已保存，Pub/Sub 参数未填齐，实时推送暂未启用。' });
      }
      onOpenChange(false);
    } catch (error) {
      if (activeRequest.current === request) {
        setErrorMsg(
          error && typeof error === 'object' && 'status' in error && error.status === 409
            ? '配置已在其他窗口更新，请关闭后重新打开并核对配置。'
            : '保存 Gmail 配置失败，请确认 Client ID、Client Secret 及 Pub/Sub 参数。',
        );
      }
    } finally {
      if (activeRequest.current === request) setSaving(false);
    }
  }

  const close = () => {
    secretReveal.clear();
    onOpenChange(false);
  };
  const scopes = config?.requiredScopes.map(googleScopeName) ?? [];
  const optionalScopes = config?.optionalScopes?.map(googleScopeName) ?? [];
  const pushFields = [
    {
      id: 'project',
      label: 'Project ID',
      value: pubsubProjectId,
      change: setPubsubProjectId,
      placeholder: 'my-gcp-project',
    },
    {
      id: 'topic',
      label: 'Topic 名称',
      value: pubsubTopic,
      change: setPubsubTopic,
      placeholder: 'gmail-push-topic',
    },
    {
      id: 'subscription',
      label: 'Subscription',
      value: pubsubSubscription,
      change: setPubsubSubscription,
      placeholder: 'projects/.../subscriptions/...',
    },
    {
      id: 'audience',
      label: 'OIDC Audience',
      value: pubsubAudience,
      change: setPubsubAudience,
      placeholder: config?.pubsubWebhookUrl,
    },
    {
      id: 'account',
      label: '推送服务账号邮箱',
      value: pubsubServiceAccountEmail,
      change: setPubsubServiceAccountEmail,
      placeholder: 'gmail-push@my-gcp-project.iam.gserviceaccount.com',
    },
  ];

  return (
    <Modal
      close={close}
      dismissDisabled={saving}
      bodyLayout="flush"
      width="wide"
      title={
        <IntegrationDialogIdentity
          id={app.id}
          name={app.name ?? 'Gmail'}
          badge={
            config
              ? !config.configured
                ? '未配置'
                : config.enabled
                  ? '已配置'
                  : '已停用'
              : undefined
          }
        />
      }
      footer={
        <DialogFooter className={integrationDialogFooter}>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!canSubmit || syncChanged}
            onClick={handleTest}
          >
            {testing && <Spinner aria-hidden="true" />}测试配置
          </Button>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={close}>
              关闭
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={!canSubmit}
              onClick={handleSave}
            >
              {saving && <Spinner aria-hidden="true" />}保存配置
            </Button>
          </div>
        </DialogFooter>
      }
    >
      <div className="integration-form" aria-busy={loading || undefined}>
        {(!secure || errorMsg || secretReveal.revealError) && (
          <Alert variant="destructive" role="alert">
            <CircleAlert className="size-4" />
            <AlertDescription>
              {!secure
                ? '请通过 HTTPS 打开后台，再输入凭据。'
                : errorMsg || secretReveal.revealError}
            </AlertDescription>
          </Alert>
        )}
        {testResult && (
          <Alert variant={testResult.state === 'verified' ? 'success' : 'warning'} role="status">
            {testResult.state === 'verified' ? (
              <CircleCheck className="size-4" />
            ) : (
              <CircleAlert className="size-4" />
            )}
            <AlertDescription>{testResult.message ?? '已完成配置校验。'}</AlertDescription>
          </Alert>
        )}
        <Frame spacing="sm">
          <FrameHeader>
            <FrameTitle>连接配置</FrameTitle>
          </FrameHeader>
          <FramePanel className="grid min-w-0 gap-3">
            <div className="integration-form-row">
              <label htmlFor="gmail-client-id">Web Client ID</label>
              {loading ? (
                <Skeleton className="h-8 w-full" />
              ) : (
                <WorkspaceInput
                  id="gmail-client-id"
                  appearance="surface"
                  className="h-8 px-2.5"
                  value={clientId}
                  disabled={disabled}
                  onChange={(event) => {
                    setClientId(event.target.value);
                    setTestResult(null);
                  }}
                  placeholder="xxxx.apps.googleusercontent.com"
                />
              )}
            </div>
            <div className="integration-form-row">
              <label htmlFor="gmail-secret">Client Secret</label>
              {loading ? (
                <Skeleton className="h-8 w-full" />
              ) : (
                <IntegrationSecretInput
                  id="gmail-secret"
                  value={clientSecret}
                  appearance="surface"
                  disabled={disabled}
                  saved={canReuseSecret}
                  placeholder={
                    canReuseSecret
                      ? '已加密保存，留空保留'
                      : config?.hasClientSecret
                        ? 'Client ID 已更换，请输入对应的新密钥'
                        : '输入 Google OAuth Client Secret'
                  }
                  revealed={secretReveal.revealed}
                  revealBusy={secretReveal.busy}
                  onToggleReveal={secretReveal.toggle}
                  onClearReveal={secretReveal.clear}
                  onChange={(value) => {
                    setClientSecret(value);
                    setTestResult(null);
                  }}
                />
              )}
            </div>
            {(loading || config) &&
              (
                [
                  ['callback', 'OAuth 回调地址', config?.callbackUrl],
                  ['webhook', '推送回调地址', config?.pubsubWebhookUrl],
                ] as const
              ).map(([kind, label, url]) => (
                <div key={kind} className="integration-form-row">
                  <label htmlFor={'gmail-' + kind}>{label}</label>
                  {loading ? (
                    <Skeleton className="h-8 w-full" />
                  ) : (
                    <InputGroup className={integrationInputGroup}>
                      <InputGroupInput
                        id={'gmail-' + kind}
                        readOnly
                        value={url ?? ''}
                        title={url}
                      />
                      <InputGroupAddon align="inline-end">
                        <InputGroupButton
                          type="button"
                          size="icon-xs"
                          disabled={!url}
                          aria-label={'复制' + label}
                          onClick={() => url && void handleCopy(kind, url)}
                        >
                          {copiedField === kind ? <Check /> : <Copy />}
                        </InputGroupButton>
                      </InputGroupAddon>
                    </InputGroup>
                  )}
                </div>
              ))}
          </FramePanel>
        </Frame>
        <Frame spacing="sm">
          <FrameHeader>
            <FrameTitle>实时推送与同步</FrameTitle>
          </FrameHeader>
          <FramePanel className="grid min-w-0 gap-3">
            <div className="flex items-center justify-between gap-3">
              <div>
                <label htmlFor="gmail-push">启用 Pub/Sub 实时推送</label>
                <p className="text-xs text-muted-foreground">
                  推送参数填齐后才会启用，未填齐也可保存配置。
                </p>
              </div>
              {loading ? (
                <Skeleton className="h-4 w-8 shrink-0" />
              ) : (
                <Switch
                  id="gmail-push"
                  checked={pubsubEnabled}
                  disabled={disabled}
                  onCheckedChange={(value: boolean) => {
                    setPubsubEnabled(value);
                    if (value) setShowPush(true);
                    setTestResult(null);
                  }}
                />
              )}
            </div>
            <div className="flex items-center justify-between gap-3">
              <div>
                <label htmlFor="gmail-sync">启用邮件同步</label>
                <p className="text-xs text-muted-foreground">
                  {syncChanged
                    ? '同步开关已修改，请先保存配置再测试。'
                    : '包含历史同步和增量补偿，关闭后暂停全部收件同步。'}
                </p>
              </div>
              {loading ? (
                <Skeleton className="h-4 w-8 shrink-0" />
              ) : (
                <Switch
                  id="gmail-sync"
                  checked={syncEnabled}
                  disabled={disabled}
                  onCheckedChange={(value: boolean) => {
                    setSyncEnabled(value);
                    setTestResult(null);
                  }}
                />
              )}
            </div>
            <Collapsible open={showPush} onOpenChange={setShowPush}>
              <CollapsibleTrigger
                className="group"
                render={<Button type="button" variant="ghost" size="xs" />}
                disabled={loading || !config}
              >
                <ChevronDown className="size-3.5 group-aria-expanded:rotate-180" />
                Pub/Sub 推送参数
              </CollapsibleTrigger>
              <AnimatedCollapsibleContent>
                <div className="grid min-w-0 gap-3 pt-2">
                  <small>启用推送时请填全以下参数。</small>
                  {pushFields.map((field) => (
                    <div key={field.id} className="integration-form-row">
                      <label htmlFor={'gmail-' + field.id}>{field.label}</label>
                      <WorkspaceInput
                        id={'gmail-' + field.id}
                        appearance="surface"
                        className="h-8 px-2.5"
                        disabled={disabled}
                        value={field.value}
                        placeholder={field.placeholder}
                        onChange={(event) => {
                          field.change(event.target.value);
                          setTestResult(null);
                        }}
                      />
                    </div>
                  ))}
                </div>
              </AnimatedCollapsibleContent>
            </Collapsible>
            <IntegrationPermissions scopes={scopes} heading="邮箱连接必需">
              {optionalScopes.length > 0 && (
                <>
                  <small>联系人头像（可选，拒绝不影响邮件同步）</small>
                  <IntegrationScopeGrid scopes={optionalScopes} />
                </>
              )}
              {loading ? (
                <Skeleton className="h-5 w-full" />
              ) : !config ? (
                <small>未能读取权限列表。</small>
              ) : (
                <small>
                  Google Cloud 应用处于测试状态时，请将授权邮箱添加到测试用户。正式对外发布前需完成
                  Google 应用验证。
                </small>
              )}
            </IntegrationPermissions>
          </FramePanel>
        </Frame>
      </div>
    </Modal>
  );
}
