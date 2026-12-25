import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, CircleAlert, CircleCheck, Copy, Eye, EyeOff } from 'lucide-react';
import { Modal } from '@/components/common/Modal';
import { notify } from '@/components/common/notifications';
import { Alert, AlertDescription } from '@/components/reui/alert';
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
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
import {
  readGmailConfig,
  revealGmailSecret,
  saveGmailConfig,
  testGmailConfig,
} from '@/services/integrations/mail';
import { refreshIntegrationAfterWrite } from '@/services/integrations/connection-state';
import { IntegrationDialogIdentity, integrationDialogFooter } from './integration-dialog-chrome';
import type { IntegrationCardApp } from './IntegrationCard';

const credentialVisibilityMs = 30_000;

export function GmailSettingsDialog({
  app,
  open,
  onOpenChange,
  onSaved,
}: {
  app: IntegrationCardApp;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved?: (config: GmailIntegrationConfigurationResponse) => void;
}) {
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [config, setConfig] = useState<GmailIntegrationConfigurationResponse | null>(null);
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [revealedSecret, setRevealedSecret] = useState<string | null>(null);
  const [revealBusy, setRevealBusy] = useState(false);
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
  const revealTimer = useRef<number | null>(null);

  const clearReveal = useCallback(() => {
    if (revealTimer.current) {
      window.clearTimeout(revealTimer.current);
      revealTimer.current = null;
    }
    setRevealedSecret(null);
  }, []);

  useEffect(() => {
    if (!open) {
      clearReveal();
      return;
    }
    let cancelled = false;
    setLoading(true);
    setErrorMsg(null);
    setTestResult(null);
    readGmailConfig()
      .then((res) => {
        if (cancelled) return;
        setConfig(res);
        setClientId(res.clientId ?? '');
        setClientSecret('');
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
    };
  }, [open, clearReveal]);

  useEffect(() => () => clearReveal(), [clearReveal]);

  async function handleCopy(kind: 'callback' | 'webhook', text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedField(kind);
      window.setTimeout(() => setCopiedField(null), 2000);
    } catch {
      setErrorMsg('无法写入剪贴板，请手动复制。');
    }
  }

  async function handleToggleReveal() {
    if (revealedSecret !== null) {
      clearReveal();
      return;
    }
    if (!config?.revision || !config.hasClientSecret) return;
    setRevealBusy(true);
    setErrorMsg(null);
    try {
      const res = await revealGmailSecret(config.revision);
      setRevealedSecret(res.value);
      revealTimer.current = window.setTimeout(clearReveal, credentialVisibilityMs);
    } catch {
      setErrorMsg('无法回显 Client Secret，请确认当前处于 HTTPS 或本机可信地址。');
    } finally {
      setRevealBusy(false);
    }
  }

  async function handleTest() {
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
      setTestResult(res);
    } catch {
      setErrorMsg('配置校验请求失败，请检查输入格式。');
    } finally {
      setTesting(false);
    }
  }

  async function handleSave() {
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
      setConfig(res);
      setClientSecret('');
      setPubsubEnabled(res.pubsubEnabled);
      setPubsubAudience(res.pubsubAudience ?? res.pubsubWebhookUrl);
      clearReveal();
      await refreshIntegrationAfterWrite('gmail');
      onSaved?.(res);
      if (pubsubEnabled && !res.pubsubEnabled) {
        notify.warning({ title: 'Gmail 配置已保存，Pub/Sub 参数未填齐，实时推送暂未启用。' });
      }
      onOpenChange(false);
    } catch {
      setErrorMsg('保存 Gmail 配置失败，请确认 Client ID、Client Secret 及 Pub/Sub 参数。');
    } finally {
      setSaving(false);
    }
  }

  if (!open) return null;

  return (
    <Modal
      close={() => {
        clearReveal();
        onOpenChange(false);
      }}
      bodyLayout="flush"
      width="wide"
      title={`配置 ${app.name ?? 'Gmail'}`}
      footer={
        <div className={integrationDialogFooter}>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              radius="lg"
              disabled={loading || testing || saving || !clientId.trim()}
              onClick={handleTest}
            >
              {testing ? '校验中…' : '测试配置'}
            </Button>
          </div>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              radius="lg"
              onClick={() => onOpenChange(false)}
            >
              取消
            </Button>
            <Button
              type="button"
              size="sm"
              radius="lg"
              disabled={
                loading ||
                saving ||
                testing ||
                !clientId.trim() ||
                (!config?.hasClientSecret && !clientSecret.trim())
              }
              onClick={handleSave}
            >
              {saving ? '保存中…' : '保存'}
            </Button>
          </div>
        </div>
      }
    >
      <div className="space-y-4 p-5">
        <IntegrationDialogIdentity
          id="gmail"
          name="Gmail 官方 API"
          purpose="Google Cloud OAuth 2.0 凭据与 Pub/Sub 推送设置"
        />
      {loading ? (
        <div className="space-y-3 py-2">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-24 w-full" />
        </div>
      ) : (
        <div className="space-y-4">
          {errorMsg && (
            <Alert variant="destructive">
              <CircleAlert className="size-4" />
              <AlertDescription>{errorMsg}</AlertDescription>
            </Alert>
          )}
          {testResult && (
            <Alert variant={testResult.state === 'verified' ? 'success' : 'warning'}>
              {testResult.state === 'verified' ? (
                <CircleCheck className="size-4" />
              ) : (
                <CircleAlert className="size-4" />
              )}
              <AlertDescription>
                {testResult.message ?? '已完成配置校验。'}
              </AlertDescription>
            </Alert>
          )}

          <Frame>
            <FrameHeader>
              <FrameTitle>Google Cloud OAuth 2.0 凭据</FrameTitle>
            </FrameHeader>
            <FramePanel className="space-y-3">
              <div>
                <label className="mb-1 block text-sm font-medium">Web Client ID</label>
                <Input
                  value={clientId}
                  onChange={(e) => setClientId(e.target.value)}
                  placeholder="xxxx.apps.googleusercontent.com"
                />
              </div>
              <div>
                <label className="mb-1 block text-sm font-medium">
                  Client Secret {config?.hasClientSecret ? '（已加密保存，留空则保持不变）' : ''}
                </label>
                <InputGroup>
                  <InputGroupInput
                    type={revealedSecret !== null ? 'text' : 'password'}
                    value={revealedSecret ?? clientSecret}
                    readOnly={revealedSecret !== null}
                    onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                      setClientSecret(e.target.value)
                    }
                    placeholder={config?.hasClientSecret ? '••••••••••••••••' : '输入 Google OAuth Client Secret'}
                  />
                  {config?.hasClientSecret && (
                    <InputGroupAddon align="inline-end">
                      <InputGroupButton
                        size="icon-xs"
                        onClick={handleToggleReveal}
                        disabled={revealBusy}
                        aria-label={revealedSecret !== null ? '隐藏密钥' : '查看已保存密钥'}
                      >
                        {revealedSecret !== null ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                      </InputGroupButton>
                    </InputGroupAddon>
                  )}
                </InputGroup>
              </div>
              {config && (
                <div className="space-y-2 pt-1">
                  <div>
                    <div className="mb-1 text-xs text-muted-foreground">OAuth 授权回调 URL（登记到 Google Cloud Console）</div>
                    <div className="flex items-center gap-2">
                      <Input value={config.callbackUrl} readOnly className="font-mono text-xs" />
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        radius="lg"
                        onClick={() => handleCopy('callback', config.callbackUrl)}
                      >
                        {copiedField === 'callback' ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                      </Button>
                    </div>
                  </div>
                  <div>
                    <div className="mb-1 text-xs text-muted-foreground">Pub/Sub 推送通知回调 URL</div>
                    <div className="flex items-center gap-2">
                      <Input value={config.pubsubWebhookUrl} readOnly className="font-mono text-xs" />
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        radius="lg"
                        onClick={() => handleCopy('webhook', config.pubsubWebhookUrl)}
                      >
                        {copiedField === 'webhook' ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                      </Button>
                    </div>
                  </div>
                </div>
              )}
            </FramePanel>
          </Frame>

          <Frame>
            <FrameHeader>
              <FrameTitle>Cloud Pub/Sub 实时推送与同步</FrameTitle>
            </FrameHeader>
            <FramePanel className="space-y-3">
              <div className="flex items-center justify-between">
                <div>
                  <div className="text-sm font-medium">启用 Pub/Sub 实时推送</div>
                  <div className="text-xs text-muted-foreground">参数齐全后才启用实时推送；未填齐也可保存配置</div>
                </div>
                <Switch checked={pubsubEnabled} onCheckedChange={setPubsubEnabled} />
              </div>
              <div className="flex items-center justify-between">
                <div>
                  <div className="text-sm font-medium">启用邮件同步</div>
                  <div className="text-xs text-muted-foreground">包含首次历史同步和后续增量补偿；关闭后暂停全部收件同步。</div>
                </div>
                <Switch checked={syncEnabled} onCheckedChange={setSyncEnabled} />
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-xs font-medium">GCP Project ID</label>
                  <Input
                    value={pubsubProjectId}
                    onChange={(e) => setPubsubProjectId(e.target.value)}
                    placeholder="my-gcp-project"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium">Pub/Sub Topic 名称</label>
                  <Input
                    value={pubsubTopic}
                    onChange={(e) => setPubsubTopic(e.target.value)}
                    placeholder="gmail-push-topic"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium">Pub/Sub Subscription（启用推送必填）</label>
                  <Input
                    value={pubsubSubscription}
                    onChange={(e) => setPubsubSubscription(e.target.value)}
                    placeholder="projects/.../subscriptions/..."
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium">OIDC Push Audience（启用推送必填）</label>
                  <Input
                    value={pubsubAudience}
                    onChange={(e) => setPubsubAudience(e.target.value)}
                    placeholder={config?.pubsubWebhookUrl}
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="mb-1 block text-xs font-medium">专用推送服务账号邮箱（启用推送必填）</label>
                  <Input
                    value={pubsubServiceAccountEmail}
                    onChange={(e) => setPubsubServiceAccountEmail(e.target.value)}
                    placeholder="gmail-push@my-gcp-project.iam.gserviceaccount.com"
                  />
                </div>
              </div>
              <div className="rounded-lg bg-muted/40 p-2.5 text-xs text-muted-foreground">
                所需受限权限（Scopes）：<code>gmail.modify</code>、<code>gmail.settings.basic</code>、<code>openid</code>、<code>userinfo.email</code>。
                若 Google Cloud OAuth 同意屏幕处于「测试中（Testing）」，请将授权邮箱添加到 Test Users；正式外部发布需完成 Google 应用验证。
              </div>
            </FramePanel>
          </Frame>
        </div>
      )}
      </div>
    </Modal>
  );
}
