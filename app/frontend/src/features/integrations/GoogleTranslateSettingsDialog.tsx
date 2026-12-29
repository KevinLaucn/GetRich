import { useLayoutEffect, useRef, useState } from 'react';
import { CircleAlert, CircleCheck } from 'lucide-react';
import { Modal } from '@/components/common/Modal';
import { notify } from '@/components/common/notifications';
import { Alert, AlertDescription } from '@/components/reui/alert';
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame';
import { Button } from '@/components/ui/button';
import { DialogFooter } from '@/components/ui/dialog';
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
  type ApiContractError,
  type GoogleTranslateConfigurationResponse,
  type GoogleTranslateTestResponse,
} from '@/services/http-client';
import { refreshIntegrationAfterWrite } from '@/services/integrations/connection-state';
import {
  getGoogleTranslateConfig,
  saveGoogleTranslateConfig,
  testGoogleTranslateConfig,
} from '@/services/integrations/google-translate';
import type { IntegrationCardApp } from './IntegrationCard';
import {
  IntegrationDialogIdentity,
  IntegrationSecretInput,
  integrationDialogFooter,
  integrationSelectTrigger,
} from './integration-dialog-chrome';

import { useCredentialReveal } from './useCredentialReveal';

const targetLanguageOptions = [
  { value: 'zh-CN', label: '简体中文 (zh-CN)' },
  { value: 'zh-TW', label: '繁體中文 (zh-TW)' },
  { value: 'en', label: 'English (en)' },
  { value: 'ja', label: '日本語 (ja)' },
  { value: 'ko', label: '한국어 (ko)' },
  { value: 'es', label: 'Español (es)' },
  { value: 'fr', label: 'Français (fr)' },
  { value: 'de', label: 'Deutsch (de)' },
] as const;

const testErrorMessages: Record<string, string> = {
  invalid_key: 'Google Cloud Translation 拒绝了此 API Key。',
  insufficient_access: 'API Key 权限不足或未启用 Cloud Translation API。',
  rate_limited: 'Google Cloud Translation 请求过于频繁或配额已达上限。',
  provider_limit: 'Google Cloud Translation 请求过于频繁或配额已达上限。',
  invalid_request: '请求参数格式有误，请检查 API Key 与目标语言。',
  unavailable: '暂时无法连接 Google Cloud Translation 服务。',
  integration_changed: '配置已在其他窗口更新，请关闭后重新打开。',
};

export interface GoogleTranslateSettingsDialogProps {
  app: IntegrationCardApp;
  canManage: boolean;
  initiallyOpen?: boolean;
}

export function GoogleTranslateSettingsDialog({
  app,
  canManage,
  initiallyOpen = false,
}: GoogleTranslateSettingsDialogProps) {
  const [open, setOpen] = useState(canManage && initiallyOpen);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [config, setConfig] = useState<GoogleTranslateConfigurationResponse | null>(null);
  const dialogSignal = useRef<AbortSignal | null>(null);
  const [apiKeyDraft, setApiKeyDraft] = useState('');
  const [targetLang, setTargetLang] = useState('zh-CN');
  const keyReveal = useCredentialReveal('google_translate_api_key', config?.revision, open && canManage && !loading);
  const [testResult, setTestResult] = useState<GoogleTranslateTestResponse | null>(null);
  const [busy, setBusy] = useState<'test' | 'save' | null>(null);
  const [error, setError] = useState('');

  const ready = Boolean(config && !loading && !loadError && busy === null);
  useLayoutEffect(() => {
    setConfig(null);
    setBusy(null);
    setLoading(true);
    setLoadError('');
    setError('');
    setTestResult(null);
    setApiKeyDraft('');
    keyReveal.clear();
    if (!open || !canManage) return;
    const controller = new AbortController();
    dialogSignal.current = controller.signal;
    void getGoogleTranslateConfig(controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        setConfig(data);
        setTargetLang(data.defaultTargetLanguage || 'zh-CN');
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setLoadError('暂时无法读取 Google Translate 配置，请关闭后重试。');
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [open, canManage, keyReveal.accountScope]);

  async function handleTest() {
    const signal = dialogSignal.current;
    if (!ready || !signal || signal.aborted || keyReveal.accountScope !== getMemoryCacheScope()) return;
    setBusy('test');
    setError('');
    setTestResult(null);
    try {
      const res = await testGoogleTranslateConfig({
        apiKey: apiKeyDraft.trim() || undefined,
        targetLanguage: targetLang,
      });
      if (keyReveal.accountScope !== getMemoryCacheScope()) return;
      const usedSavedKey = !apiKeyDraft.trim() && config?.configured;
      if (usedSavedKey) void refreshIntegrationAfterWrite('lifecycle');
      if (signal.aborted) return;
      setTestResult(res);
      if (!usedSavedKey) return;

      // Testing a saved key writes health and rotates the revision. Preserve the
      // language draft, but never silently accept edits from another window.
      const latest = await getGoogleTranslateConfig(signal).catch(() => null);
      if (signal.aborted) return;
      if (!latest) {
        setLoadError('测试后未能刷新 Google Translate 配置，请关闭后重试。');
      } else if (!latest.configured || latest.enabled !== config.enabled ||
        latest.apiKeyMasked !== config.apiKeyMasked ||
        latest.defaultTargetLanguage !== config.defaultTargetLanguage) {
        setLoadError(testErrorMessages.integration_changed);
      } else {
        setConfig(latest);
      }
    } catch (err) {
      if (signal.aborted) return;
      const code = (err as ApiContractError)?.code ?? '';
      setError(testErrorMessages[code] ?? '合成文本测试失败，请稍后重试。');
    } finally {
      if (!signal.aborted) setBusy(null);
    }
  }

  async function handleSave() {
    const signal = dialogSignal.current;
    if (!ready || !signal || signal.aborted || keyReveal.accountScope !== getMemoryCacheScope()) return;
    if (!apiKeyDraft.trim() && !config?.configured) {
      setError('首次配置请填写 Google Cloud Translation API Key。');
      return;
    }
    setBusy('save');
    setTestResult(null);
    setError('');
    try {
      const updated = await saveGoogleTranslateConfig({
        apiKey: apiKeyDraft.trim() || undefined,
        defaultTargetLanguage: targetLang,
        revision: config?.revision ?? null,
      });
      if (keyReveal.accountScope !== getMemoryCacheScope()) return;
      void refreshIntegrationAfterWrite('lifecycle');
      if (signal.aborted) return;
      setConfig(updated);
      setTargetLang(updated.defaultTargetLanguage || 'zh-CN');
      setApiKeyDraft('');
      keyReveal.clear();
      const scopeKey = keyReveal.accountScope;
      if (!updated.enabled) {
        notify.success({ title: 'Google Translate 配置已保存，服务仍停用，本次未验证。', scopeKey });
      } else if (updated.health === 'error') {
        notify.warning({ title: 'Google Translate 配置已保存，但验证失败。', scopeKey });
      } else {
        const title = updated.health === 'healthy'
          ? 'Google Translate 配置已保存并验证。'
          : 'Google Translate 配置已保存，尚未验证。';
        notify.success({ title, scopeKey });
      }
    } catch (err) {
      if (signal.aborted) return;
      const code = (err as ApiContractError)?.code ?? '';
      setError(testErrorMessages[code] ?? '保存配置失败，请检查输入后重试。');
    } finally {
      if (!signal.aborted) setBusy(null);
    }
  }

  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={!canManage}
        onClick={() => setOpen(true)}
      >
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
          title={
            <IntegrationDialogIdentity
              id={app.id}
              name={app.name ?? 'Google Translate'}
              connected={config?.configured && config.enabled && config.health === 'healthy'}
              badge={
                loading || loadError || !config
                  ? undefined
                  : config.configured
                    ? config.enabled
                      ? config.health === 'healthy'
                        ? '运行正常'
                        : config.health === 'error'
                          ? '连接异常'
                          : '已配置'
                      : '已停用'
                    : '未配置'
              }
            />
          }
          footer={
            <DialogFooter className={integrationDialogFooter}>
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!ready}
                  onClick={handleTest}
                >
                  {busy === 'test' ? <Spinner className="mr-1.5 size-3.5" /> : null}
                  合成文本测试
                </Button>
              </div>
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(false)}>
                  关闭
                </Button>
                <Button type="button" size="sm" disabled={!ready} onClick={handleSave}>
                  {busy === 'save' ? <Spinner className="mr-1.5 size-3.5" /> : null}
                  保存配置
                </Button>
              </div>
            </DialogFooter>
          }
        >
          <div className="integration-form">
            <Frame spacing="sm">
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
                      <label htmlFor="gt-api-key" className="text-sm font-medium">
                        API Key
                      </label>
                      {loading ? (
                        <Skeleton className="h-8 w-full" />
                      ) : (
                        <form
                          autoComplete="off"
                          className="min-w-0"
                          onSubmit={(e) => e.preventDefault()}
                        >
                          <IntegrationSecretInput
                            appearance="surface"
                            id="gt-api-key"
                            disabled={busy !== null}
                            label="API Key"
                            value={apiKeyDraft}
                            saved={Boolean(config?.configured)}
                            revealed={keyReveal.revealed}
                            revealBusy={keyReveal.busy}
                            placeholder={
                              config?.configured
                                ? `已保存 (${config.apiKeyMasked ?? '••••'})，留空保留当前密钥`
                                : '输入 Google Cloud API Key'
                            }
                            onToggleReveal={() => void keyReveal.toggle()}
                            onClearReveal={keyReveal.clear}
                            onChange={(value) => {
                              setApiKeyDraft(value);
                              setTestResult(null);
                              setError('');
                            }}
                          />
                        </form>
                      )}
                      <small className="text-muted-foreground">
                        密钥仅保存在服务端加密存储，通过请求头传递，不进入 URL 或日志。
                      </small>
                    </div>

                    <div className="integration-form-row">
                      <label htmlFor="gt-target-lang" className="text-sm font-medium">
                        默认目标语言
                      </label>
                      {loading ? (
                        <Skeleton className="h-8 w-full" />
                      ) : (
                        <Select
                          items={targetLanguageOptions}
                          disabled={busy !== null}
                          value={targetLang}
                          onValueChange={(value: string | null) => {
                            if (!value) return;
                            setTargetLang(value);
                            setTestResult(null);
                            setError('');
                          }}
                        >
                          <SelectTrigger id="gt-target-lang" className={integrationSelectTrigger}>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {targetLanguageOptions.map((option) => (
                              <SelectItem key={option.value} value={option.value}>
                                {option.label}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      )}
                    </div>

                    {!loading && testResult ? (
                      <Alert variant={testResult.state === 'verified' ? 'success' : 'destructive'}>
                        {testResult.state === 'verified' ? (
                          <CircleCheck className="size-4" />
                        ) : (
                          <CircleAlert className="size-4" />
                        )}
                        <AlertDescription>
                          {testResult.state === 'verified'
                            ? `验证通过（合成文本译文：${testResult.translatedText ?? '—'}）`
                            : (testResult.message ?? '测试失败')}
                        </AlertDescription>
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
