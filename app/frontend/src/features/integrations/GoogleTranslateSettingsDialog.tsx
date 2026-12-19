import { useEffect, useRef, useState } from 'react';
import { CircleAlert, CircleCheck, Eye, EyeOff } from 'lucide-react';
import { Modal } from '@/components/common/Modal';
import { Alert, AlertDescription } from '@/components/reui/alert';
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame';
import { Button } from '@/components/ui/button';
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
  type ApiContractError,
  type GoogleTranslateConfigurationResponse,
  type GoogleTranslateTestResponse,
} from '@/services/http-client';
import { integrationStatuses } from '@/services/integrations/connection-state';
import {
  getGoogleTranslateConfig,
  saveGoogleTranslateConfig,
  testGoogleTranslateConfig,
} from '@/services/integrations/google-translate';
import type { IntegrationCardApp } from './IntegrationCard';
import { IntegrationDialogIdentity, integrationDialogFooter } from './integration-dialog-chrome';

const credentialVisibilityMs = 30_000;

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
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [config, setConfig] = useState<GoogleTranslateConfigurationResponse | null>(null);
  const [apiKeyDraft, setApiKeyDraft] = useState('');
  const [targetLang, setTargetLang] = useState('zh-CN');
  const [revealedKey, setRevealedKey] = useState<string | null>(null);
  const [revealing, setRevealing] = useState(false);
  const [testResult, setTestResult] = useState<GoogleTranslateTestResponse | null>(null);
  const [busy, setBusy] = useState<'test' | 'save' | null>(null);
  const [error, setError] = useState('');
  const [savedNotice, setSavedNotice] = useState(false);
  const revealTimer = useRef<number | undefined>(undefined);

  const clearRevealed = () => {
    if (revealTimer.current) {
      window.clearTimeout(revealTimer.current);
      revealTimer.current = undefined;
    }
    setRevealedKey(null);
  };

  useEffect(() => () => clearRevealed(), []);

  useEffect(() => {
    if (!open || !canManage) return undefined;
    const controller = new AbortController();
    setLoading(true);
    setLoadError('');
    setError('');
    setTestResult(null);
    setSavedNotice(false);
    setApiKeyDraft('');
    clearRevealed();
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
  }, [open, canManage]);

  async function handleReveal() {
    if (!config?.revision) return;
    if (revealedKey !== null) {
      clearRevealed();
      return;
    }
    setRevealing(true);
    setError('');
    try {
      const res = await requestAccountOperation('integrationCredentialReveal', {
        body: {
          credential: 'google_translate_api_key',
          revision: config.revision,
        },
      });
      setRevealedKey(res.value);
      revealTimer.current = window.setTimeout(() => setRevealedKey(null), credentialVisibilityMs);
    } catch {
      setError('无法回显已保存的 API Key，请确认当前为 HTTPS 或本机可信地址。');
    } finally {
      setRevealing(false);
    }
  }

  async function handleTest() {
    setBusy('test');
    setError('');
    setSavedNotice(false);
    setTestResult(null);
    try {
      const res = await testGoogleTranslateConfig({
        apiKey: apiKeyDraft.trim() || undefined,
        targetLanguage: targetLang,
      });
      setTestResult(res);
      if (!apiKeyDraft.trim()) {
        integrationStatuses.invalidate('lifecycle');
        void integrationStatuses.refresh('lifecycle', { force: true });
      }
    } catch (err) {
      const code = (err as ApiContractError)?.code ?? '';
      setError(testErrorMessages[code] ?? '合成文本测试失败，请稍后重试。');
    } finally {
      setBusy(null);
    }
  }

  async function handleSave() {
    if (!apiKeyDraft.trim() && !config?.configured) {
      setError('首次配置请填写 Google Cloud Translation API Key。');
      return;
    }
    setBusy('save');
    setError('');
    setSavedNotice(false);
    try {
      const updated = await saveGoogleTranslateConfig({
        apiKey: apiKeyDraft.trim() || undefined,
        defaultTargetLanguage: targetLang,
        revision: config?.revision ?? null,
      });
      setConfig(updated);
      setApiKeyDraft('');
      clearRevealed();
      setSavedNotice(true);
      integrationStatuses.invalidate('lifecycle');
      await integrationStatuses.refresh('lifecycle', { force: true });
    } catch (err) {
      const code = (err as ApiContractError)?.code ?? '';
      setError(testErrorMessages[code] ?? '保存配置失败，请检查输入后重试。');
    } finally {
      setBusy(null);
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
            clearRevealed();
            setOpen(false);
          }}
          width="wide"
          title={
            <IntegrationDialogIdentity
              id={app.id}
              name={app.name ?? 'Google Translate'}
              purpose={app.purpose}
              badge={
                config?.configured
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
            <div className={integrationDialogFooter}>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={loading || busy !== null}
                  onClick={handleTest}
                >
                  {busy === 'test' ? <Spinner className="mr-1.5 size-3.5" /> : null}
                  合成文本测试
                </Button>
              </div>
              <div className="flex items-center gap-2">
                <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(false)}>
                  关闭
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={loading || busy !== null}
                  onClick={handleSave}
                >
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
                    <label htmlFor="gt-api-key" className="text-sm font-medium">
                      Cloud Translation API Key（Basic v2）
                    </label>
                    <InputGroup>
                      <InputGroupInput
                        id="gt-api-key"
                        type={revealedKey !== null ? 'text' : 'password'}
                        value={revealedKey !== null ? revealedKey : apiKeyDraft}
                        readOnly={revealedKey !== null}
                        placeholder={
                          config?.configured
                            ? `已保存 (${config.apiKeyMasked ?? '••••'})，留空保留当前密钥`
                            : '输入 Google Cloud API Key'
                        }
                        onChange={(event: React.ChangeEvent<HTMLInputElement>) => {
                          setApiKeyDraft(event.target.value);
                          setTestResult(null);
                          setError('');
                          setSavedNotice(false);
                        }}
                      />
                      {config?.configured ? (
                        <InputGroupAddon align="inline-end">
                          <InputGroupButton
                            type="button"
                            size="icon-xs"
                            aria-label={revealedKey !== null ? '隐藏已保存密钥' : '查看已保存密钥'}
                            disabled={revealing}
                            onClick={handleReveal}
                          >
                            {revealedKey !== null ? (
                              <EyeOff className="size-3.5" />
                            ) : (
                              <Eye className="size-3.5" />
                            )}
                          </InputGroupButton>
                        </InputGroupAddon>
                      ) : null}
                    </InputGroup>
                    <small className="text-muted-foreground">
                      密钥仅保存在服务端加密存储，通过请求头传递，不进入 URL 或日志。
                    </small>
                  </div>

                  <div className="grid gap-1.5">
                    <label htmlFor="gt-target-lang" className="text-sm font-medium">
                      默认目标语言
                    </label>
                    <Select
                      value={targetLang}
                      onValueChange={(value: string | null) => {
                        if (!value) return;
                        setTargetLang(value);
                        setTestResult(null);
                        setError('');
                        setSavedNotice(false);
                      }}
                    >
                      <SelectTrigger id="gt-target-lang">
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
                  </div>

                  {testResult ? (
                    <Alert variant={testResult.state === 'verified' ? 'success' : 'error'}>
                      {testResult.state === 'verified' ? (
                        <CircleCheck className="size-4" />
                      ) : (
                        <CircleAlert className="size-4" />
                      )}
                      <AlertDescription>
                        {testResult.state === 'verified'
                          ? `验证通过（合成文本译文：${testResult.translatedText ?? '—'}）`
                          : testResult.message ?? '测试失败'}
                      </AlertDescription>
                    </Alert>
                  ) : null}

                  {savedNotice ? (
                    <Alert variant="success">
                      <CircleCheck className="size-4" />
                      <AlertDescription>Google Translate 配置已保存并验证。</AlertDescription>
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
