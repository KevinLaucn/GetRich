import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { Modal } from '@/components/common/Modal';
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
import { Spinner } from '@/components/ui/spinner';
import type { ApiContractError, OpenAiTranslateConfig } from '@/services/http-client';
import { refreshIntegrationAfterWrite } from '@/services/integrations/connection-state';
import { openAiTranslate } from '@/services/integrations/openai-translate';
import type { IntegrationCardApp } from './IntegrationCard';
import { IntegrationDialogIdentity, integrationDialogFooter } from './integration-dialog-chrome';

const errorCopy: Record<string, string> = {
  invalid_request: '请检查 API Key 和模型名称。',
  invalid_key: 'OpenAI 拒绝了此 API Key，请检查密钥是否有效。',
  insufficient_access: '此密钥无权使用所选模型，请检查项目权限和模型名称。',
  rate_limited: 'OpenAI 请求频率或额度受限，请检查项目额度，稍后重试。',
  integration_disabled: '请先在服务卡片启用 AI 翻译。',
  integration_changed: '配置已在其他窗口更新，请关闭后重新打开。',
};

function Configuration({ app, close }: { app: IntegrationCardApp; close: () => void }) {
  const [config, setConfig] = useState<OpenAiTranslateConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [model, setModel] = useState('');
  const [key, setKey] = useState('');
  const [revealed, setRevealed] = useState<string | null>(null);
  const [busy, setBusy] = useState<'save' | 'test' | 'reveal' | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const actions = useRef<AbortController | null>(null);
  const revealTimer = useRef<number | undefined>(undefined);
  const clearReveal = () => {
    window.clearTimeout(revealTimer.current);
    setRevealed(null);
  };

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    void openAiTranslate
      .read(controller.signal)
      .then((value) => {
        if (controller.signal.aborted) return;
        setConfig(value);
        setModel(value.model);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError('暂时无法读取 AI 翻译配置。');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [attempt]);

  useEffect(
    () => () => {
      actions.current?.abort();
      window.clearTimeout(revealTimer.current);
    },
    [],
  );

  useEffect(() => {
    const hide = () => {
      if (!document.hidden) return;
      window.clearTimeout(revealTimer.current);
      setRevealed(null);
    };
    document.addEventListener('visibilitychange', hide);
    return () => document.removeEventListener('visibilitychange', hide);
  }, []);

  async function act(action: 'save' | 'test' | 'reveal') {
    if (!config || actions.current) return;
    if (action === 'reveal' && revealed !== null) {
      clearReveal();
      return;
    }
    const controller = new AbortController();
    actions.current = controller;
    setBusy(action);
    setError('');
    setNotice('');
    try {
      if (action === 'reveal') {
        if (!config.revision) return;
        const result = await openAiTranslate.reveal(config.revision, controller.signal);
        if (controller.signal.aborted || document.hidden) return;
        setRevealed(result.value);
        revealTimer.current = window.setTimeout(() => setRevealed(null), 30_000);
        return;
      }
      const value =
        action === 'save'
          ? await openAiTranslate.save(
              {
                apiKey: key.trim() || undefined,
                model: model.trim(),
                revision: config.revision ?? null,
              },
              controller.signal,
            )
          : await openAiTranslate.test(controller.signal);
      if (controller.signal.aborted) return;
      setConfig(value);
      setModel(value.model);
      setKey('');
      clearReveal();
      setNotice(
        action === 'save'
          ? value.verified
            ? '配置已保存，合成文本验证通过。'
            : '配置已保存。'
          : '合成文本验证通过。',
      );
      void refreshIntegrationAfterWrite('lifecycle');
    } catch (err) {
      if (!controller.signal.aborted) {
        if (action === 'test') {
          void refreshIntegrationAfterWrite('lifecycle');
          try {
            const latest = await openAiTranslate.read(controller.signal);
            if (!controller.signal.aborted) setConfig(latest);
          } catch {
            // Keep the specific test error if the follow-up status read fails.
          }
        }
        if (controller.signal.aborted) return;
        setError(
          errorCopy[(err as ApiContractError).code] ??
            (action === 'reveal'
              ? '无法回显密钥，请确认使用 HTTPS 或本机可信地址。'
              : action === 'test'
                ? '连接验证失败，请稍后重试。'
                : '配置未能保存，请稍后重试。'),
        );
      }
    } finally {
      if (actions.current === controller) actions.current = null;
      if (!controller.signal.aborted) setBusy(null);
    }
  }

  const changed = Boolean(key.trim()) || model.trim() !== config?.model;
  return (
    <Modal
      title={
        <IntegrationDialogIdentity
          id={app.id}
          name={app.name ?? 'AI 翻译（OpenAI）'}
          purpose={app.purpose}
          badge={
            config?.configured
              ? config.enabled
                ? config.verified
                  ? '已验证'
                  : '待验证'
                : '已停用'
              : '未配置'
          }
        />
      }
      close={() => {
        if (!busy) close();
      }}
      width="wide"
      footer={
        <div className={integrationDialogFooter}>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={loading || Boolean(busy) || !config?.enabled || changed}
            onClick={() => void act('test')}
          >
            {busy === 'test' && <Spinner />}测试连接
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={
              loading ||
              Boolean(busy) ||
              !config ||
              !changed ||
              !model.trim() ||
              (!config.configured && !key.trim())
            }
            onClick={() => void act('save')}
          >
            {busy === 'save' && <Spinner />}保存配置
          </Button>
        </div>
      }
    >
      {loading ? (
        <div className="space-y-3">
          <Skeleton className="h-9 w-full" />
          <Skeleton className="h-9 w-full" />
        </div>
      ) : (
        <div className="space-y-3">
          {config ? (
            <Frame>
              <FrameHeader>
                <FrameTitle>OpenAI API 配置</FrameTitle>
              </FrameHeader>
              <FramePanel className="space-y-3">
                <label className="block space-y-1">
                  <span>OpenAI API Key</span>
                  <InputGroup>
                    <InputGroupInput
                      id="openai-translation-api-key"
                      type={revealed !== null ? 'text' : 'password'}
                      placeholder={config.apiKeyMasked ?? '输入 API Key'}
                      value={revealed ?? key}
                      readOnly={revealed !== null}
                      disabled={Boolean(busy)}
                      autoComplete="off"
                      onChange={(event: ChangeEvent<HTMLInputElement>) =>
                        setKey(event.currentTarget.value)
                      }
                    />
                    {config.configured && !key && (
                      <InputGroupAddon align="inline-end">
                        <InputGroupButton
                          type="button"
                          size="icon-xs"
                          disabled={Boolean(busy)}
                          aria-label={revealed === null ? '显示已保存的 API Key' : '隐藏 API Key'}
                          onClick={() => void act('reveal')}
                        >
                          {revealed === null ? <Eye /> : <EyeOff />}
                        </InputGroupButton>
                      </InputGroupAddon>
                    )}
                  </InputGroup>
                </label>
                <label className="block space-y-1">
                  <span>模型</span>
                  <Input
                    value={model}
                    disabled={Boolean(busy)}
                    onChange={(event: ChangeEvent<HTMLInputElement>) =>
                      setModel(event.currentTarget.value)
                    }
                  />
                </label>
                <p className="text-muted-foreground">
                  使用 OpenAI API 项目额度，不使用 Codex 或 ChatGPT
                  订阅额度。测试连接只发送示例文本。
                </p>
              </FramePanel>
            </Frame>
          ) : (
            <Button variant="outline" size="sm" onClick={() => setAttempt((value) => value + 1)}>
              重试读取
            </Button>
          )}
          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          {notice && (
            <p role="status" className="text-muted-foreground">
              {notice}
            </p>
          )}
        </div>
      )}
    </Modal>
  );
}

export function OpenAiTranslateSettingsDialog({
  app,
  canManage,
  initiallyOpen = false,
}: {
  app: IntegrationCardApp;
  canManage: boolean;
  initiallyOpen?: boolean;
}) {
  const [open, setOpen] = useState(canManage && initiallyOpen);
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
      {canManage && open && <Configuration app={app} close={() => setOpen(false)} />}
    </>
  );
}
