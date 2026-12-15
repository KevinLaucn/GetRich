import { useEffect, useState } from 'react';
import { CircleAlert, CircleCheck } from 'lucide-react';
import { Modal } from '@/components/common/Modal';
import { Alert, AlertDescription } from '@/components/reui/alert';
import { Frame, FramePanel } from '@/components/reui/frame';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import {
  requestAccountOperation,
  type NylasIntegrationConfigurationResponse,
  type ZernioIntegrationConfigurationResponse,
} from '@/services/http-client';
import { integrationStatuses } from '@/services/integrations/connection-state';
import { IntegrationCard, type IntegrationCardApp } from './IntegrationCard';

type Provider = 'nylas' | 'zernio';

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
  return (
    <>
      <IntegrationCard
        app={app}
        statusDetail={statusDetail}
        connectionControls={
          canManage ? (
            <Button type="button" variant="outline" size="sm" onClick={() => setOpen(true)}>
              配置
            </Button>
          ) : (
            <small className="text-muted-foreground">仅真实模式下的管理员可配置</small>
          )
        }
      />
      {canManage && open && (
        <ProviderConnectionDialog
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
  const isNylas = provider === 'nylas';
  const [config, setConfig] = useState<
    NylasIntegrationConfigurationResponse | ZernioIntegrationConfigurationResponse
  >();
  const [apiKey, setApiKey] = useState('');
  const [applicationId, setApplicationId] = useState('');
  const [region, setRegion] = useState<'us' | 'eu'>('us');
  const [webhookSecret, setWebhookSecret] = useState('');
  const [webhookDestinationId, setWebhookDestinationId] = useState('');
  const [flags, setFlags] = useState({
    webhookEnabled: false,
    syncEnabled: false,
    trackingEnabled: false,
  });
  const [busy, setBusy] = useState<'test' | 'save'>();
  const [readError, setReadError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{
    ok: boolean;
    message: string;
    callback?: keyof typeof callbackLabels;
  }>();
  const nylas = config && 'callbackUrl' in config ? config : undefined;
  const secure = globalThis.isSecureContext === true;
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

  const canSubmit =
    secure &&
    !busy &&
    !!config &&
    Boolean(apiKey.trim() || config.hasApiKey) &&
    (!isNylas || !!applicationId.trim());

  async function submit(mode: 'test' | 'save') {
    if (!canSubmit) return;
    const generation = integrationStatuses.getGeneration();
    setBusy(mode);
    setResult(undefined);
    const key = { apiKey: apiKey.trim() || undefined };
    const mail = {
      ...key,
      applicationId: applicationId.trim(),
      region,
      webhookSecret: webhookSecret.trim() || undefined,
      webhookDestinationId: webhookDestinationId.trim() || undefined,
      ...flags,
    };
    try {
      if (mode === 'test') {
        const probe = isNylas
          ? await requestAccountOperation('nylasConfigurationTest', { body: mail })
          : await requestAccountOperation('zernioConfigurationTest', { body: key });
        setResult({
          ok: probe.state === 'verified',
          message: resultMessages[probe.state] ?? '无法验证连接。',
          callback: 'callbackState' in probe ? probe.callbackState : undefined,
        });
      } else {
        const next = isNylas
          ? await requestAccountOperation('nylasConfigurationUpdate', { body: mail })
          : await requestAccountOperation('zernioConfigurationUpdate', { body: key });
        setConfig(next);
        setApiKey('');
        setWebhookSecret('');
        setResult({ ok: true, message: '已保存配置。' });
        if (generation === integrationStatuses.getGeneration()) {
          void integrationStatuses.refresh(provider, { force: true });
        }
      }
    } catch {
      setResult({
        ok: false,
        message:
          mode === 'save' ? '未保存。请先测试连接，再检查配置。' : '暂时无法检测连接，请重试。',
      });
    } finally {
      setBusy(undefined);
    }
  }

  return (
    <Modal title={`配置 ${name}`} close={close} headerVariant="gradient" width="wide">
      <div className="grid gap-4 p-4">
        {!secure ? (
          <Alert variant="warning">
            <CircleAlert aria-hidden="true" />
            <AlertDescription>请通过 HTTPS 打开后台，再输入凭据。</AlertDescription>
          </Alert>
        ) : null}
        <Frame>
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
                          setApplicationId(event.target.value);
                          setResult(undefined);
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
                            setRegion(item);
                            setResult(undefined);
                          }}
                        >
                          {item === 'us' ? '美国' : '欧洲'}
                        </Button>
                      ))}
                    </div>
                  </>
                ) : null}
                <label className="grid gap-1">
                  API Key
                  <Input
                    type="password"
                    autoComplete="new-password"
                    value={apiKey}
                    placeholder={config.hasApiKey ? '已保存，留空则保留' : '输入 API Key'}
                    onChange={(event: React.ChangeEvent<HTMLInputElement>) => {
                      setApiKey(event.target.value);
                      setResult(undefined);
                    }}
                  />
                </label>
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
                    <label className="grid gap-1">
                      Webhook 签名密钥
                      <Input
                        type="password"
                        autoComplete="new-password"
                        value={webhookSecret}
                        placeholder={
                          nylas.hasWebhookSecret ? '已保存，留空则保留' : '不启用 Webhook 时可留空'
                        }
                        onChange={(event: React.ChangeEvent<HTMLInputElement>) => {
                          setWebhookSecret(event.target.value);
                          setResult(undefined);
                        }}
                      />
                    </label>
                    <label className="grid gap-1">
                      Webhook 目标 ID
                      <Input
                        type="text"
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
                  </>
                ) : null}
              </fieldset>
            )}
          </FramePanel>
        </Frame>
        {result && (
          <Alert
            variant={result.ok ? 'success' : 'destructive'}
            role={result.ok ? 'status' : 'alert'}
          >
            {result.ok ? <CircleCheck aria-hidden="true" /> : <CircleAlert aria-hidden="true" />}
            <AlertDescription>{result.message}</AlertDescription>
          </Alert>
        )}
        <div className="flex flex-wrap justify-end gap-2">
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
      </div>
    </Modal>
  );
}
