import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  ExternalLink,
  KeyRound,
  LogOut,
  RefreshCw,
  ShieldCheck,
  Terminal,
} from 'lucide-react';
import { notify } from '@/components/common/notifications';
import { Badge } from '@/components/reui/badge';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/common/Modal';
import { Progress } from '@/components/ui/progress';
import { DateTimeText } from '@/components/common/datetime';
import type { IntegrationCardApp } from '@/features/integrations/IntegrationCard';
import {
  IntegrationDialogIdentity,
  integrationDialogFooter,
} from '@/features/integrations/integration-dialog-chrome';
import type {
  CodexLoginStartResponse,
  ProviderHealthState,
} from '@/generated/api';
import { appQueryClient, cachePolicies, queryKeys } from '@/lib/query-client';
import { refreshIntegrationAfterWrite } from '@/services/integrations/connection-state';
import {
  cancelCodexLogin,
  logoutCodexAccount,
  readCodexModels,
  readCodexStatus,
  readCodexUsage,
  startCodexLogin,
  testCodexConnection,
} from '@/services/integrations/codex';

const STATE_LABELS: Record<ProviderHealthState, string> = {
  not_installed: '未安装',
  disconnected: '未连接',
  authorizing: '正在授权',
  connected: '已连接',
  disabled: '已停用',
  auth_expired: '授权失效',
  quota_exhausted: '额度不足',
  model_unavailable: '模型不可用',
  runtime_error: '运行时异常',
};

export function CodexSettingsDialog({
  app,
  live,
  scope,
}: {
  app: IntegrationCardApp;
  live: boolean;
  scope: string;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [pendingAuth, setPendingAuth] = useState<CodexLoginStartResponse | null>(null);
  const [testNotice, setTestNotice] = useState<string>('');

  const statusQuery = useQuery({
    queryKey: queryKeys.integrations.codexStatus(scope),
    queryFn: () => readCodexStatus(),
    enabled: live && open,
    staleTime: cachePolicies.integrationSettings.staleTime,
  });

  const modelsQuery = useQuery({
    queryKey: queryKeys.agent.models(scope, 'openai-codex'),
    queryFn: () => readCodexModels(),
    enabled: live && open && statusQuery.data?.state === 'connected',
    staleTime: cachePolicies.integrationSettings.staleTime,
  });

  const usageQuery = useQuery({
    queryKey: queryKeys.integrations.codexUsage(scope),
    queryFn: () => readCodexUsage(),
    enabled: live && open && statusQuery.data?.state === 'connected',
    staleTime: cachePolicies.integrationSettings.staleTime,
  });

  const refreshAll = async () => {
    await Promise.all([
      appQueryClient.invalidateQueries({ queryKey: queryKeys.integrations.codexStatus(scope) }),
      appQueryClient.invalidateQueries({ queryKey: queryKeys.integrations.codexUsage(scope) }),
      appQueryClient.invalidateQueries({ queryKey: queryKeys.agent.all }),
      appQueryClient.invalidateQueries({ queryKey: queryKeys.integrations.lifecycle(scope) }),
      refreshIntegrationAfterWrite('lifecycle'),
    ]);
  };

  const handleStartLogin = async (mode: 'chatgpt' | 'chatgpt_device_code') => {
    setBusy(true);
    setTestNotice('');
    try {
      const res = await startCodexLogin(mode);
      setPendingAuth(res);
      if (res.authUrl && mode === 'chatgpt') {
        window.open(res.authUrl, '_blank', 'noopener,noreferrer');
      }
      await refreshAll();
    } catch (err) {
      notify.error({ title: err instanceof Error ? err.message : '发起 ChatGPT 授权失败' });
    } finally {
      setBusy(false);
    }
  };

  const handleCancelLogin = async () => {
    setBusy(true);
    try {
      await cancelCodexLogin(pendingAuth?.loginId);
      setPendingAuth(null);
      await refreshAll();
    } catch (err) {
      notify.error({ title: err instanceof Error ? err.message : '取消授权失败' });
    } finally {
      setBusy(false);
    }
  };

  const handleLogout = async () => {
    setBusy(true);
    try {
      await logoutCodexAccount();
      setPendingAuth(null);
      notify.success({ title: '已断开 ChatGPT 账号' });
      await refreshAll();
    } catch (err) {
      notify.error({ title: err instanceof Error ? err.message : '断开账号失败' });
    } finally {
      setBusy(false);
    }
  };

  const handleTest = async () => {
    setBusy(true);
    setTestNotice('');
    try {
      const res = await testCodexConnection();
      setTestNotice(res.message);
      await refreshAll();
    } catch (err) {
      setTestNotice(err instanceof Error ? err.message : '测试失败');
    } finally {
      setBusy(false);
    }
  };

  const status = statusQuery.data;
  const models = modelsQuery.data?.items ?? [];
  const headerBadge = !live
    ? '示例模式'
    : status
      ? STATE_LABELS[status.state]
      : app.connectionStatus === 'healthy'
        ? '已连接'
        : app.connectionStatus === 'disabled'
          ? '已停用'
          : '未连接';

  return (
    <>
      <Button type="button" variant="outline" size="sm" onClick={() => setOpen(true)}>
        管理
      </Button>
      {open ? (
        <Modal
          title={`配置 ${app.name ?? 'OpenAI Codex'}`}
          close={() => setOpen(false)}
          bodyLayout="flush"
          width="wide"
          footer={
            <div className={integrationDialogFooter}>
              <div className="flex items-center gap-2">
                {live ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={() => void handleTest()}
                  >
                    <ShieldCheck className="mr-1.5 size-3.5" aria-hidden="true" />
                    测试连接
                  </Button>
                ) : null}
              </div>
              <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(false)}>
                关闭
              </Button>
            </div>
          }
        >
          <div className="grid gap-4 px-5 py-4">
            <IntegrationDialogIdentity
              id={app.id}
              name={app.name ?? 'OpenAI Codex'}
              purpose={app.purpose}
              badge={headerBadge}
            />

            {!live ? (
              <div className="rounded-lg border border-border bg-muted/30 p-4 text-sm text-muted-foreground">
                当前处于示例数据模式。请切换为真实数据源并登录管理员账号后，连接您的 OpenAI Codex 运行时与 ChatGPT 订阅账号。
              </div>
            ) : (
              <div className="space-y-4">
            {/* 账号与授权 */}
            <section className="space-y-3 rounded-xl border border-border p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <KeyRound className="size-4 text-primary" aria-hidden="true" />
                  <span className="text-sm font-medium">ChatGPT 账号授权</span>
                  {status ? (
                    <Badge variant={status.state === 'connected' ? 'default' : 'outline'}>
                      {STATE_LABELS[status.state]}
                    </Badge>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={busy}
                    onClick={() => void refreshAll()}
                  >
                    <RefreshCw className="mr-1 size-3" aria-hidden="true" />
                    刷新状态
                  </Button>
                  {status?.account ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      disabled={busy}
                      onClick={() => void handleLogout()}
                    >
                      <LogOut className="mr-1 size-3" aria-hidden="true" />
                      断开账号
                    </Button>
                  ) : null}
                </div>
              </div>

              {status?.account ? (
                <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
                  <span>账号：{status.account.email || 'ChatGPT 用户'}</span>
                  {status.account.planType ? (
                    <span>订阅计划：{status.account.planType}</span>
                  ) : null}
                  <span>认证方式：{status.account.authMode}</span>
                </div>
              ) : (
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    disabled={busy || !status?.installed || !status?.enabled}
                    onClick={() => void handleStartLogin('chatgpt_device_code')}
                  >
                    使用设备码授权（推荐远程服务端）
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busy || !status?.installed || !status?.enabled}
                    onClick={() => void handleStartLogin('chatgpt')}
                  >
                    浏览器 OAuth 授权
                  </Button>
                </div>
              )}

              {pendingAuth ? (
                <div className="space-y-2 rounded-lg border border-border bg-muted/30 p-3 text-xs">
                  {pendingAuth.userCode ? (
                    <p>
                      请访问{' '}
                      <a
                        href={pendingAuth.verificationUrl || 'https://auth.openai.com/codex/device'}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 font-medium text-primary underline"
                      >
                        {pendingAuth.verificationUrl || 'OpenAI 设备授权页'}
                        <ExternalLink className="size-3" aria-hidden="true" />
                      </a>{' '}
                      并输入授权码：
                      <strong className="ml-1 rounded bg-background px-2 py-0.5 font-mono text-sm">
                        {pendingAuth.userCode}
                      </strong>
                    </p>
                  ) : pendingAuth.authUrl ? (
                    <p>
                      如果浏览器未自动打开授权页，请点击：
                      <a
                        href={pendingAuth.authUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="ml-1 inline-flex items-center gap-1 font-medium text-primary underline"
                      >
                        打开 ChatGPT 授权页面
                        <ExternalLink className="size-3" aria-hidden="true" />
                      </a>
                    </p>
                  ) : null}
                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      size="xs"
                      onClick={() => void refreshAll()}
                    >
                      我已完成授权，检查状态
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => void handleCancelLogin()}
                    >
                      取消授权
                    </Button>
                  </div>
                </div>
              ) : null}
            </section>

            {/* 运行环境 */}
            <section className="space-y-2.5 rounded-xl border border-border p-3.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Terminal className="size-4 text-primary" aria-hidden="true" />
                  <span className="text-sm font-medium">运行环境与连通性</span>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={busy}
                  onClick={() => void handleTest()}
                >
                  <ShieldCheck className="mr-1 size-3" aria-hidden="true" />
                  测试连接
                </Button>
              </div>
              <div className="flex flex-wrap items-center gap-4 text-xs text-muted-foreground">
                <span>Codex CLI：{status?.installed ? '已安装' : '未安装'}</span>
                {status?.version ? <span>版本：{status.version}</span> : null}
                <span>协议兼容：{status?.compatible ? '兼容' : '待检查'}</span>
              </div>
              {testNotice || status?.message ? (
                <p className="text-xs text-foreground">
                  {testNotice || status?.message}
                </p>
              ) : null}
            </section>

            {/* 可用模型（只读官方目录） */}
            <section className="space-y-3 rounded-xl border border-border p-3.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-medium">可用模型</span>
                {models.length > 0 ? (
                  <Badge variant="outline">{models.length} 个模型</Badge>
                ) : null}
              </div>
              {models.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  连接 ChatGPT 账号后即可读取官方可用模型目录。
                </p>
              ) : (
                <ul className="divide-y divide-border/60 rounded-lg border border-border/60">
                  {models.map((m) => (
                    <li
                      key={m.modelId}
                      className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                    >
                      <span className="font-medium text-foreground">{m.displayName}</span>
                      <span className="text-muted-foreground">{m.modelId}</span>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            {/* 订阅额度 */}
            <section className="space-y-2.5 rounded-xl border border-border p-3.5">
              <span className="text-sm font-medium">官方订阅额度</span>
              {usageQuery.data?.available && (usageQuery.data.windows?.length ?? 0) > 0 ? (
                <div className="space-y-2.5">
                  {(usageQuery.data.windows ?? []).map((w) => (
                    <div key={w.windowLabel} className="space-y-1">
                      <div className="flex items-center justify-between text-xs">
                        <span>{w.windowLabel}</span>
                        <span className="text-muted-foreground">
                          已用 {w.usedPercent.toFixed(1)}%
                          {w.resetsAt ? (
                            <>
                              {' · 重置：'}
                              <DateTimeText value={w.resetsAt} mode="compact" />
                            </>
                          ) : null}
                        </span>
                      </div>
                      <Progress value={Math.min(100, Math.max(0, w.usedPercent))} />
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">
                  {usageQuery.data?.message || '连接账号后可查看官方返回的使用额度窗口。'}
                </p>
              )}
            </section>
              </div>
            )}
          </div>
        </Modal>
      ) : null}
    </>
  );
}
