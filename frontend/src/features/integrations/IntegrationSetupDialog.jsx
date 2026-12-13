import { useEffect, useId, useRef, useState } from 'react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleDot,
  Info,
  PlugZap,
  X,
} from 'lucide-react';
import { WorkspaceDialogContent } from '@/components/common/WorkspaceDialogContent';
import { ActionTooltip } from '@/components/common/ActionTooltip';
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert';
import { Badge } from '@/components/reui/badge';
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame';
import { IconTile } from '@/components/reui/icon-tile';
import {
  Stepper,
  StepperContent,
  StepperIndicator,
  StepperItem,
  StepperNav,
  StepperPanel,
  StepperSeparator,
  StepperTitle,
  StepperTrigger,
} from '@/components/reui/stepper';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { getIntegrationSetup, integrationAuthLabels } from '@/config/integrations';
import { checkIntegrationDraft, createIntegrationDraft } from '@/services/integrations';
import {
  authorizeNylasMailbox,
  canUseLocalNylasEndpoint,
  localNylasSetupUrl,
  saveNylasConnection,
  testNylasConnection,
} from '@/services/integrations/nylas';
import { Spinner } from '@/components/ui/spinner';
import { Input } from '@/components/ui/input';
import { NylasConnectionStatus } from './NylasConnectionStatus';
import { IntegrationBrand } from './IntegrationBrand';
import { IntegrationSetupFields } from './IntegrationSetupFields';
import {
  clearNylasAuthOutcome,
  hasAuthorizedNylasMailbox,
  matchesNylasConfiguration,
  nylasSetupMode,
  readNylasAuthOutcome,
  savedNylasVerification,
} from './nylasSetupState';

// ReUI Sheet 23 wizard, hosted in the shared centered Dialog.
const steps = ['来源', '配置'];
const statusInfo = {
  idle: [CircleDot, '尚未测试'],
  invalid: [CircleAlert, '请检查上方必填项'],
  valid: [CircleCheck, '已通过本地字段检查'],
  blocked: [CircleAlert, '配置条件未满足'],
  unavailable: [CircleDot, '服务端连接验证未启用'],
  verified: [CircleCheck, 'Nylas 应用验证通过'],
  failed: [CircleAlert, '连接验证失败'],
  testing: [Spinner, '正在验证 Nylas 应用…'],
};

const authorizationNotices = {
  expired: '授权已过期，请重新添加邮箱。',
  cancelled: '此次邮箱授权已取消。',
  failed: '此次邮箱授权未完成，请重试。',
};

function AuthorizationFeedback({ outcome, authorized, error }) {
  const notice = error || authorizationNotices[outcome];
  if (notice) {
    return (
      <Alert variant="warning">
        <CircleAlert aria-hidden="true" />
        <AlertDescription>{notice}</AlertDescription>
      </Alert>
    );
  }
  if (outcome !== 'connected' || !authorized) return null;
  return (
    <Alert role="status" variant="success">
      <CircleCheck aria-hidden="true" />
      <AlertDescription>邮箱授权成功，已自动保存。</AlertDescription>
    </Alert>
  );
}

function NylasMailboxFlow({ local, mode, authOutcome }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const configured = local?.configured;
  const authorized = hasAuthorizedNylasMailbox(configured);

  async function startAuthorization() {
    if (!configured || busy) return;
    setError('');
    setBusy(true);
    try {
      await authorizeNylasMailbox(configured.region);
    } catch (reason) {
      setError(reason.message);
      setBusy(false);
    }
  }

  return (
    <>
      <DialogHeader className="shrink-0 border-b px-5 py-3">
        <DialogTitle>Nylas 邮箱</DialogTitle>
        <DialogDescription>管理已授权的邮箱，或添加新邮箱。</DialogDescription>
      </DialogHeader>
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain px-5 py-4">
        {mode === 'loading' ? (
          <p className="text-sm text-muted-foreground" role="status">
            正在读取邮箱授权状态…
          </p>
        ) : configured ? (
          <NylasConnectionStatus
            metadata={configured}
            configured={configured}
            callbackUrl={local.callbackUrl}
            onAuthorize={startAuthorization}
            busy={busy}
            managed
          />
        ) : (
          <Alert variant="warning">
            <CircleAlert aria-hidden="true" />
            <AlertDescription>
              {mode === 'unavailable'
                ? '无法读取邮箱授权状态，请刷新页面后重试。'
                : '服务端尚未就绪，暂时无法添加邮箱。'}
            </AlertDescription>
          </Alert>
        )}
        <AuthorizationFeedback outcome={authOutcome} authorized={authorized} error={error} />
      </div>
      <footer className="flex shrink-0 items-center justify-end border-t bg-muted px-5 py-3">
        <DialogClose render={<Button type="button" size="sm" />}>完成</DialogClose>
      </footer>
    </>
  );
}

function ConnectionTest({ providerCheck, result, onTest, disabled, saved }) {
  const hint = '测试不会保存设置，也不会开始同步。';
  const checks = [
    ['检查配置', result?.config ?? 'idle'],
    [providerCheck, result?.provider ?? 'idle'],
  ];
  return (
    <Frame spacing="default" className="min-w-0">
      <FrameHeader className="flex-row flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1">
          <FrameTitle>连接测试</FrameTitle>
          <ActionTooltip
            label={hint}
            trigger={
              <Button type="button" variant="ghost" size="icon-xs" aria-label={hint}>
                <Info aria-hidden="true" />
              </Button>
            }
          />
        </div>
        <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={onTest}>
          {saved ? (
            <Check data-icon="inline-start" aria-hidden="true" />
          ) : (
            <PlugZap data-icon="inline-start" aria-hidden="true" />
          )}
          {saved ? '已验证' : '测试连接'}
        </Button>
      </FrameHeader>
      <FramePanel>
        <ol className="flex flex-col gap-2" aria-live="polite">
          {checks.map(([label, status]) => {
            const [Icon, message] = statusInfo[status];
            return (
              <li key={label} className="flex items-start gap-2.5">
                <Icon
                  className={
                    'mt-0.5 size-4 shrink-0 ' +
                    (status === 'verified' || status === 'valid'
                      ? 'text-success'
                      : 'text-muted-foreground')
                  }
                  aria-hidden="true"
                />
                <div className="flex min-w-0 flex-col gap-0.5">
                  <span className="text-sm font-medium">{label}</span>
                  <span className="text-xs text-muted-foreground">{message}</span>
                </div>
              </li>
            );
          })}
        </ol>
      </FramePanel>
    </Frame>
  );
}

function SetupFlow({ app, setup, local, localState, onConfigured, authOutcome }) {
  const id = useId();
  const [step, setStep] = useState(2);
  const [edits, setEdits] = useState({});
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const revision = useRef(0);
  const secureContext = window.isSecureContext;
  const hasOAuth = setup.method === 'oauth';
  const isInsecure = setup.method === 'key' && !secureContext;
  const configured = local?.configured;
  const draft = {
    ...createIntegrationDraft(app),
    ...(configured ? { name: configured.name, region: configured.region } : {}),
    ...edits,
  };
  const saved = matchesNylasConfiguration(draft, configured);
  const displayedResult = saved ? savedNylasVerification : result;
  const localLoading = localState === 'loading';
  const localFailed = localState === 'failed';
  const authorized = saved && hasAuthorizedNylasMailbox(configured);

  function handleEdit(field, value) {
    revision.current++;
    setError('');
    setEdits((current) => ({ ...current, [field]: value }));
    setResult(null);
  }

  async function testConnection() {
    if (saved || localLoading || localFailed) return;
    const next = checkIntegrationDraft(setup, draft, secureContext);
    setError('');
    if (!local || next.config !== 'valid') {
      setResult(next);
      return;
    }
    const attempt = ++revision.current;
    setBusy('test');
    setResult({ ...next, provider: 'testing' });
    try {
      const response = await testNylasConnection(draft);
      if (attempt === revision.current)
        setResult({
          ...next,
          provider: 'verified',
          metadata: response.result,
          testId: response.testId,
        });
    } catch (reason) {
      if (attempt === revision.current) {
        setResult({ ...next, provider: 'failed' });
        setError(reason.message);
      }
    } finally {
      setBusy('');
    }
  }

  async function saveConfiguration() {
    if (!result?.testId) return;
    setError('');
    setBusy('save');
    try {
      const next = await saveNylasConnection(result.testId);
      onConfigured(next);
      setEdits({});
      setResult(null);
    } catch (reason) {
      setResult(null);
      setError(reason.message);
    } finally {
      setBusy('');
    }
  }

  async function startAuthorization() {
    if (!saved) return;
    setError('');
    setBusy('authorize');
    try {
      await authorizeNylasMailbox(configured.region);
    } catch (reason) {
      setError(reason.message);
      setBusy('');
    }
  }

  return (
    <Stepper
      value={step}
      onValueChange={setStep}
      role="group"
      className="flex min-h-0 flex-1 flex-col"
      indicators={{ completed: <Check aria-hidden="true" /> }}
    >
      <header className="flex shrink-0 flex-col gap-2.5 border-b px-5 py-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 flex-col gap-0.5">
            <DialogTitle>连接 {app.name}</DialogTitle>
            <DialogDescription>设置授权方式与连接信息。</DialogDescription>
          </div>
          <DialogClose
            render={<Button type="button" variant="ghost" size="icon-sm" aria-label="关闭配置" />}
          >
            <X aria-hidden="true" />
          </DialogClose>
        </div>
        <StepperNav role="tablist" aria-label="连接配置步骤" className="flex items-center">
          {steps.map((label, index) => {
            const number = index + 1;
            return (
              <StepperItem key={label} step={number} className="min-w-0">
                <StepperTrigger
                  type="button"
                  id={id + '-step-' + number}
                  aria-controls={id + '-panel-' + number}
                  className="min-w-0 gap-1.5"
                >
                  <StepperIndicator className="[&_svg:not([class*=size-])]:size-3.5">
                    {number}
                  </StepperIndicator>
                  <StepperTitle className="truncate">{label}</StepperTitle>
                </StepperTrigger>
                {number < steps.length && <StepperSeparator className="mx-2.5" />}
              </StepperItem>
            );
          })}
        </StepperNav>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <div className="flex flex-col gap-4 px-5 py-4">
          <div className="flex min-w-0 items-center gap-3">
            <IconTile variant="outline">
              <IntegrationBrand id={app.id} compact />
            </IconTile>
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="text-sm font-medium">{app.name}</span>
              <span className="text-xs text-muted-foreground">{app.purpose}</span>
            </div>
            <Badge variant="outline" className="shrink-0">
              {integrationAuthLabels[setup.method]}
            </Badge>
          </div>
          <StepperPanel>
            <StepperContent value={1}>
              <section id={id + '-panel-1'} role="tabpanel" aria-labelledby={id + '-step-1'}>
                <Frame spacing="default">
                  <FrameHeader>
                    <FrameTitle>已选集成</FrameTitle>
                  </FrameHeader>
                  <FramePanel>
                    <p className="text-sm text-muted-foreground">{setup.guidance}</p>
                  </FramePanel>
                </Frame>
              </section>
            </StepperContent>
            <StepperContent value={2}>
              <section
                id={id + '-panel-2'}
                role="tabpanel"
                aria-labelledby={id + '-step-2'}
                className="flex flex-col gap-4"
              >
                <Frame spacing="default">
                  <FrameHeader>
                    <FrameTitle>连接配置</FrameTitle>
                  </FrameHeader>
                  <FramePanel className="flex flex-col gap-4">
                    <IntegrationSetupFields
                      prefix={id}
                      setup={setup}
                      values={draft}
                      errors={displayedResult?.errors ?? {}}
                      secureContext={secureContext}
                      locked={
                        localLoading || localFailed || busy === 'save' || busy === 'authorize'
                      }
                      hasStoredCredential={!!configured}
                      onEdit={handleEdit}
                    />
                    <p className="text-sm text-muted-foreground">{setup.guidance}</p>
                    {configured && !saved && !draft.apiKey.trim() && (
                      <p className="text-sm text-muted-foreground">
                        修改配置后需要重新输入并验证 API Key。
                      </p>
                    )}
                    {isInsecure && (
                      <Alert variant="info">
                        <Info aria-hidden="true" />
                        <AlertDescription>此地址未启用 HTTPS，不能填写凭据。</AlertDescription>
                      </Alert>
                    )}
                    {hasOAuth && (
                      <div>
                        <Button type="button" variant="outline" size="sm" disabled>
                          前往授权
                        </Button>
                      </div>
                    )}
                  </FramePanel>
                </Frame>
                <ConnectionTest
                  providerCheck={setup.check}
                  result={displayedResult}
                  disabled={!!busy || localLoading || localFailed || saved}
                  saved={saved}
                  onTest={testConnection}
                />
                {local && (
                  <NylasConnectionStatus
                    metadata={result?.metadata ?? configured}
                    configured={configured}
                    callbackUrl={local.callbackUrl}
                    onAuthorize={startAuthorization}
                    busy={!!busy || !saved}
                  />
                )}
                {localLoading && (
                  <p className="text-sm text-muted-foreground" role="status">
                    正在读取已保存的配置…
                  </p>
                )}
                {localFailed && (
                  <Alert variant="warning">
                    <CircleAlert aria-hidden="true" />
                    <AlertDescription>无法读取已保存的配置，请刷新页面后重试。</AlertDescription>
                  </Alert>
                )}
                <AuthorizationFeedback
                  outcome={authOutcome}
                  authorized={authorized}
                  error={error}
                />
              </section>
            </StepperContent>
          </StepperPanel>
        </div>
      </div>
      <footer className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t bg-muted px-5 py-3">
        <p className="min-w-0 text-xs text-muted-foreground">
          {step === 1
            ? '已从集成目录选择'
            : authorized
              ? '应用配置与邮箱授权均已保存'
              : saved
                ? '应用配置已保存，请单独授权邮箱'
                : localLoading
                  ? '正在读取应用配置'
                  : localFailed
                    ? '配置状态不可用'
                    : '通过服务端验证后才可保存'}
        </p>
        <div className="ms-auto flex items-center gap-2">
          {step === 1 ? (
            <>
              <DialogClose render={<Button type="button" variant="outline" size="sm" />}>
                取消
              </DialogClose>
              <Button type="button" size="sm" onClick={() => setStep(2)}>
                继续
                <ChevronRight data-icon="inline-end" aria-hidden="true" />
              </Button>
            </>
          ) : (
            <>
              <Button type="button" variant="outline" size="sm" onClick={() => setStep(1)}>
                <ChevronLeft data-icon="inline-start" aria-hidden="true" />
                返回
              </Button>
              {saved ? (
                <DialogClose render={<Button type="button" size="sm" disabled={!!busy} />}>
                  完成
                </DialogClose>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  disabled={!result?.testId || !!busy}
                  onClick={saveConfiguration}
                >
                  {busy === 'save' ? '保存中…' : '保存配置'}
                </Button>
              )}
            </>
          )}
        </div>
      </footer>
    </Stepper>
  );
}

export function IntegrationSetupDialog({ app, local, localState, onConfigured }) {
  const setup = getIntegrationSetup(app.id);
  const [instance, setInstance] = useState(0);
  const [authOutcome, setAuthOutcome] = useState(
    () => app.id === 'nylas' && canUseLocalNylasEndpoint() && readNylasAuthOutcome(location.search),
  );
  useEffect(() => {
    if (authOutcome && readNylasAuthOutcome(location.search) === authOutcome) {
      history.replaceState(history.state, '', clearNylasAuthOutcome(location));
    }
  }, [authOutcome]);
  if (!setup) return null;
  const isNylas = app.id === 'nylas';
  const needsMac = isNylas && !canUseLocalNylasEndpoint();
  if (needsMac) {
    return (
      <Dialog>
        <DialogTrigger render={<Button size="sm" type="button" />}>
          <Info aria-hidden="true" data-icon="inline-start" />
          查看连接方式
        </DialogTrigger>
        <WorkspaceDialogContent width="wide">
          <DialogHeader>
            <DialogTitle>在 Mac mini 上连接 Nylas 邮箱</DialogTitle>
            <DialogDescription>当前页面是局域网预览，不能发起邮箱授权。</DialogDescription>
          </DialogHeader>
          <Alert variant="info">
            <Info aria-hidden="true" />
            <AlertTitle>下一步</AlertTitle>
            <AlertDescription>
              <p>用 Mac mini 的浏览器打开下方地址，在 Nylas 中添加邮箱。</p>
              <p>不要在 Windows 上打开这个 localhost 地址，它只指向当前电脑。</p>
            </AlertDescription>
          </Alert>
          <Input aria-label="Mac mini 本机配置地址" value={localNylasSetupUrl} readOnly />
        </WorkspaceDialogContent>
      </Dialog>
    );
  }
  const mode = nylasSetupMode(isNylas, localState, local);
  const mailboxOnly = mode !== 'manual';
  const triggerLabel = mailboxOnly ? '管理邮箱' : local?.configured ? '管理配置' : '连接';
  return (
    <Dialog
      defaultOpen={!!authOutcome}
      onOpenChange={(open) => {
        if (open) setInstance((count) => count + 1);
        else setAuthOutcome(null);
      }}
    >
      <DialogTrigger
        render={<Button size="sm" type="button" />}
        aria-label={triggerLabel + ' ' + app.name}
      >
        <PlugZap aria-hidden="true" data-icon="inline-start" />
        {triggerLabel}
      </DialogTrigger>
      <WorkspaceDialogContent
        width="wide"
        showCloseButton={mailboxOnly}
        className="flex max-h-[80svh] min-h-0 flex-col gap-0 overflow-hidden p-0"
      >
        {mailboxOnly ? (
          <NylasMailboxFlow key={instance} local={local} mode={mode} authOutcome={authOutcome} />
        ) : (
          <SetupFlow
            key={instance}
            app={app}
            setup={setup}
            local={local}
            localState={localState}
            onConfigured={onConfigured}
            authOutcome={authOutcome}
          />
        )}
      </WorkspaceDialogContent>
    </Dialog>
  );
}
