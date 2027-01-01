import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Modal } from '@/components/common/Modal';
import { WorkspaceInput } from '@/components/common/WorkspaceField';
import { notify } from '@/components/common/notifications';
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { DialogFooter } from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import {
  broadcastQueryInvalidation,
  cachePolicies,
  getActiveCacheScopeKey,
  getMemoryCacheScope,
  queryKeys,
  subscribeCacheScope,
} from '@/lib/query-client';
import { broadcastChatDirectoryChange, refreshChatKeys } from '@/services/chat/cache';
import type {
  ApiContractError,
  WechatBotAccount,
  WechatBotAction,
  WechatBotLogin,
  WechatBotStatus,
} from '@/services/http-client';
import { getLifecycleSummary, integrationStatuses, refreshIntegrationAfterWrite } from '@/services/integrations/connection-state';
import {
  beginWechatBinding,
  cancelWechatBinding,
  fetchWechatBot,
  manageWechatAccount,
  pollWechatBinding,
} from '@/services/integrations/wechat-bot';
import { IntegrationCard, type IntegrationCardApp } from './IntegrationCard';
import {
  IntegrationDialogIdentity,
  IntegrationSecretInput,
  integrationDialogFooter,
} from './integration-dialog-chrome';

interface Props {
  app: IntegrationCardApp;
  live: boolean;
  canManage: boolean;
  active: boolean;
  initiallyOpen: boolean;
  toggling: boolean;
  onToggle: (enabled: boolean, revision: string) => Promise<void>;
}

export function WeChatBotCard({
  app,
  live,
  canManage,
  active,
  initiallyOpen,
  toggling,
  onToggle,
}: Props) {
  const scope = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope);
  const client = useQueryClient();
  const [open, setOpen] = useState(canManage && initiallyOpen);
  const queryKey = queryKeys.integrations.provider(scope, app.id);
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => fetchWechatBot(signal),
    enabled: canManage,
    ...cachePolicies.integrationSettings,
    refetchInterval: cachePolicies.integrationSettings.staleTime,
    retry: false,
  });
  const status = canManage ? query.data : undefined;
  // A peer can change the binding without refreshing this window's lifecycle
  // summary. Reconcile the service badge and totals with the new account list.
  useEffect(() => {
    if (!status || query.isError || query.isFetching || toggling || getMemoryCacheScope() !== scope) return;
    const lifecycle = integrationStatuses.getSnapshot();
    if (lifecycle.lifecycle?.pending) return;
    const summary = getLifecycleSummary(lifecycle, app.id);
    if (summary && summary.revision !== status.revision) void refreshIntegrationAfterWrite('lifecycle');
  }, [app.id, scope, status, query.isError, query.isFetching, toggling]);
  useEffect(() => {
    if (!active || !canManage || (!status && query.isError)) setOpen(false);
  }, [active, canManage, status, query.isError]);
  const update =
    status?.updateAvailable && status.latestVersion
      ? `官方插件有更新 · ${status.latestVersion}`
      : null;
  const detail = !live
    ? '示例模式'
    : !canManage
      ? '仅管理员可配置'
      : query.isError
        ? '无法读取最新配置'
        : !status
          ? '正在读取配置…'
          : (update ??
            (status.accounts.length
              ? `已绑定 ${status.accounts.length} 个微信账号`
              : '尚未绑定微信账号'));

  async function refresh(updated?: WechatBotStatus, lifecycle = true) {
    if (getMemoryCacheScope() !== scope) return;
    await client.cancelQueries({ queryKey });
    if (getMemoryCacheScope() !== scope) return;
    if (updated) client.setQueryData(queryKey, updated);
    else void query.refetch();
    broadcastQueryInvalidation(queryKey);
    if (lifecycle) void refreshIntegrationAfterWrite('lifecycle');
    void refreshChatKeys([queryKeys.social.connections(getActiveCacheScopeKey())]);
    broadcastChatDirectoryChange();
  }

  return (
    <IntegrationCard
      app={app}
      statusDetail={detail}
      connectionControls={
        <>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!canManage || toggling}
            aria-busy={open && !status && query.isFetching}
            onClick={() => {
              setOpen(!open);
              if (!open) void query.refetch();
            }}
          >
            {open && !status && query.isFetching ? (
              <>
                <Spinner />
                取消
              </>
            ) : (
              '配置'
            )}
          </Button>
          {status && status.accounts.length > 0 && (
            <Switch
              checked={status.enabled}
              disabled={toggling || query.isError || query.isFetching}
              aria-label="启用微信 Bot"
              onCheckedChange={(enabled: boolean) =>
                void onToggle(enabled, status.revision).then(() => refresh(undefined, false))
              }
            />
          )}
          {status && open && (
            <WeChatBotDialog
              key={scope}
              app={app}
              scope={scope}
              status={status}
              refresh={refresh}
              stale={query.isError}
              update={update}
              close={() => setOpen(false)}
            />
          )}
        </>
      }
    />
  );
}

const accountState: Record<string, string> = {
  connected: '已连接',
  expired: '授权已过期',
  disabled: '已停用',
  disconnected: '连接中断',
};
const loginState: Record<string, string> = {
  waiting: '请用本人微信扫码，勿转发二维码。',
  scanned: '已扫码，请在微信上确认。',
  need_pin: '请填写微信显示的验证码。',
  expired: '二维码已过期。',
  blocked: '微信拒绝了本次授权，请检查账号权限。',
  already_bound: '该微信已绑定，请在微信中检查原有授权。',
};
const bindingErrors: Record<string, string> = {
  integration_changed: '配置已变更，请核对最新账号状态后重试。',
  wechat_unavailable: '暂时无法连接微信，请稍后重试。',
  wechat_rate_limited: '操作过于频繁，请稍后重试。',
  wechat_binding_conflict: '该微信已绑定或已达到 16 个账号上限。更新已有账号请点「重新授权」。',
  wechat_reauthorization_mismatch: '扫码微信与原账号不符，原绑定未变。请用原微信重新扫码。',
  wechat_login_expired: '本次授权已过期，请重新扫码。',
  invalid_request: '请检查账号名称或验证码后重试。',
};

type AccountTarget = { account: WechatBotAccount; revision: string };

function WeChatBotDialog({
  app,
  status,
  scope,
  refresh,
  stale,
  update,
  close,
}: {
  app: IntegrationCardApp;
  status: WechatBotStatus;
  scope: string;
  refresh: (updated?: WechatBotStatus) => Promise<void>;
  stale: boolean;
  update: string | null;
  close: () => void;
}) {
  const [name, setName] = useState('');
  const [login, setLogin] = useState<WechatBotLogin>();
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState<'start' | 'poll' | 'manage'>();
  const [unbind, setUnbind] = useState<AccountTarget>();
  const [reauth, setReauth] = useState<AccountTarget>();
  const [error, setError] = useState('');
  const qrImage = useRef<HTMLImageElement>(null);
  const loginId = useRef<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const secure = globalThis.isSecureContext === true;
  const paused = !status.enabled && status.accounts.length > 0;
  const changed = !!reauth && reauth.revision !== status.revision;
  const accountBusy = !!busy || !!login || !!reauth || stale;
  const waiting = login && ['waiting', 'scanned'].includes(login.state);
  const needPin = login?.state === 'need_pin';
  const confirming = login?.state === 'confirming';

  useEffect(() => {
    qrImage.current?.scrollIntoView({ block: 'nearest' });
  }, [login?.id, login?.state]);

  // Never hand a pending QR session to a later login or server. PINs and
  // QR images stay in the mounted dialog only, outside the query cache.
  useEffect(() => {
    const controller = new AbortController();
    request.current = controller;
    return () => {
      controller.abort();
      if (loginId.current && getMemoryCacheScope() === scope) {
        void cancelWechatBinding(loginId.current).catch(() => {});
      }
    };
  }, [scope]);

  useEffect(() => {
    if (!waiting || !login || error || paused || stale || changed) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const next = await pollWechatBinding(login.id, controller.signal);
        if (controller.signal.aborted || loginId.current !== login.id) return;
        setLogin({
          ...next,
          qrDataUrl: next.state === 'waiting' ? (next.qrDataUrl ?? login.qrDataUrl) : null,
        });
      } catch (reason) {
        if (controller.signal.aborted || loginId.current !== login.id) return;
        const code = (reason as ApiContractError).code;
        if (code === 'wechat_login_expired') {
          setLogin({ id: login.id, state: 'expired' });
        } else {
          if (code === 'integration_changed') {
            resetLogin();
            void refresh();
          }
          setError(bindingErrors[code] ?? '未能读取扫码状态，请重试。');
        }
      }
    }, 1_000);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [waiting, login, error, paused, stale, changed]);

  function resetLogin(target?: AccountTarget) {
    const id = loginId.current;
    loginId.current = null;
    setReauth(target);
    setLogin(undefined);
    setError('');
    setPin('');
    if (id && getMemoryCacheScope() === scope) void cancelWechatBinding(id).catch(() => {});
  }

  async function bind(target = reauth) {
    const signal = request.current?.signal;
    if (busy || !secure || paused || stale || changed || !signal || signal.aborted) return;
    if (scope !== getMemoryCacheScope()) return;
    setError('');
    setBusy(needPin || confirming ? 'poll' : 'start');
    try {
      if (login && (needPin || confirming)) {
        const next = await pollWechatBinding(
          login.id,
          signal,
          needPin ? pin : undefined,
          confirming,
        );
        if (signal.aborted) return;
        if (next.state === 'confirmed') {
          loginId.current = null;
          setLogin(undefined);
          setReauth(undefined);
          if (!target) setName('');
          notify.success({ title: target ? '微信账号已重新授权' : '微信账号已绑定' });
          await refresh();
        } else {
          setLogin(next);
          if (next.state === 'need_pin') setError('验证码未通过，请核对微信提示。');
        }
      } else {
        resetLogin(target);
        const next = await beginWechatBinding(
          target
            ? { connectionId: target.account.connectionId, revision: target.revision }
            : { displayName: name.trim() },
        );
        if (signal.aborted) {
          if (getMemoryCacheScope() === scope) void cancelWechatBinding(next.id).catch(() => {});
          return;
        }
        loginId.current = next.id;
        setLogin(next);
      }
    } catch (reason) {
      if (signal.aborted) return;
      const code = (reason as ApiContractError).code;
      if (code === 'integration_changed') resetLogin();
      else if (confirming || code === 'wechat_login_expired') resetLogin(target);
      if (confirming || code === 'integration_changed') void refresh();
      setError(bindingErrors[code] ?? '未能确认授权结果，请核对已绑定账号。');
    } finally {
      setBusy(undefined);
      setPin('');
    }
  }

  async function manage(connectionId: string, action: WechatBotAction, revision = status.revision) {
    if (accountBusy || scope !== getMemoryCacheScope()) return;
    setError('');
    setBusy('manage');
    try {
      await refresh(await manageWechatAccount(connectionId, revision, action));
    } catch (reason) {
      setError(
        bindingErrors[(reason as ApiContractError).code] ?? '操作结果未确认，请核对账号状态。',
      );
      void refresh();
    } finally {
      setBusy(undefined);
    }
  }

  const valid = needPin
    ? /^\d{1,16}$/.test(pin)
    : confirming
      ? Boolean(login?.ownerHint)
      : !!reauth || (name.trim().length > 0 && [...name.trim()].length <= 64);
  return (
    <Modal
      title={
        <IntegrationDialogIdentity
          id={app.id}
          name={app.name ?? '微信 Bot'}
          badge={paused ? '已停用' : undefined}
        />
      }
      width="wide"
      bodyLayout="flush"
      close={close}
      dismissDisabled={Boolean(busy)}
      footer={
        <DialogFooter className={integrationDialogFooter}>
          <Button type="button" size="sm" variant="ghost" disabled={Boolean(busy)} onClick={close}>
            关闭
          </Button>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {(login || reauth) && (
              <Button
                size="sm"
                variant="outline"
                disabled={Boolean(busy)}
                onClick={() => resetLogin()}
              >
                {reauth ? '取消重新授权' : '取消绑定'}
              </Button>
            )}
            {stale ? (
              <Button size="sm" onClick={() => void refresh()}>
                刷新状态
              </Button>
            ) : changed ? null : waiting && error ? (
              <Button size="sm" onClick={() => setError('')}>
                重试查询
              </Button>
            ) : (
              !waiting &&
              !paused && (
                <Button
                  type="button"
                  size="sm"
                  onClick={() => void bind()}
                  disabled={!valid || !!busy || !secure}
                >
                  {busy && busy !== 'manage' && <Spinner />}
                  {confirming
                    ? reauth
                      ? '确认重新授权'
                      : '确认绑定'
                    : needPin
                      ? '提交验证码'
                      : login || reauth
                        ? '重新扫码'
                        : '生成二维码'}
                </Button>
              )
            )}
          </div>
        </DialogFooter>
      }
    >
      <div className="integration-form">
        <Frame spacing="sm" className="min-w-0">
          <FrameHeader>
            <FrameTitle>连接配置</FrameTitle>
          </FrameHeader>
          <FramePanel className="grid min-w-0 gap-3">
            {!secure ? (
              <small role="alert">请使用 HTTPS 访问后再扫码。</small>
            ) : paused ? (
              <small>请先在集成页面启用微信 Bot。</small>
            ) : reauth ? (
              <p className="wrap-anywhere">
                请用原微信为 {reauth.account.displayName}（{reauth.account.ownerHint}）重新授权。
                {!reauth.account.enabled && '重新授权后仍保持停用。'}
              </p>
            ) : (
              <div className="integration-form-row">
                <label htmlFor="wechat-bot-name">账号备注</label>
                <WorkspaceInput
                  id="wechat-bot-name"
                  appearance="surface"
                  className="h-8 px-2.5"
                  value={name}
                  placeholder="例如，工作微信"
                  autoComplete="off"
                  disabled={!!busy || !!login}
                  onChange={(event) => setName(event.target.value)}
                />
              </div>
            )}
            {busy === 'start' && (
              <Skeleton
                className="mx-auto aspect-square w-full max-w-64"
                aria-label="正在生成二维码"
              />
            )}
            {login && !paused && !changed && (
              <div className="grid min-w-0 gap-2" aria-live="polite">
                {login.state === 'waiting' &&
                  login.qrDataUrl?.startsWith('data:image/png;base64,') && (
                    <img
                      ref={qrImage}
                      className="mx-auto aspect-square w-full max-w-64"
                      src={login.qrDataUrl}
                      alt="微信绑定二维码"
                    />
                  )}
                {confirming && reauth ? (
                  <p>本次扫码账号为 {login.ownerHint}。请核对账号后确认，原有聊天记录会保留。</p>
                ) : confirming ? (
                  <p>仅在本人刚完成扫码时确认。微信账号 {login.ownerHint} 将能查询你的待办。</p>
                ) : (
                  <small>{loginState[login.state]}</small>
                )}
                {needPin && (
                  <div className="integration-form-row">
                    <label htmlFor="wechat-bot-pin">微信验证码</label>
                    <IntegrationSecretInput
                      id="wechat-bot-pin"
                      appearance="surface"
                      label="微信验证码"
                      value={pin}
                      disabled={!!busy}
                      autoComplete="one-time-code"
                      onChange={setPin}
                    />
                  </div>
                )}
              </div>
            )}
            <small className="text-muted-foreground">
              仅绑定的微信本人可私聊发送 /帮助、/状态、/待办。
            </small>
            {update && (
              <a
                className="text-muted-foreground underline"
                target="_blank"
                rel="noopener noreferrer"
                href="https://www.npmjs.com/package/@tencent-weixin/openclaw-weixin?activeTab=versions"
              >
                {update}（当前参考版本 {status.protocolVersion}）
              </a>
            )}
            {(error || stale || changed) && (
              <small role="alert" className="text-destructive">
                {changed
                  ? bindingErrors.integration_changed
                  : error || '无法读取最新配置，请刷新。'}
              </small>
            )}
          </FramePanel>
        </Frame>
        <Frame spacing="sm" className="min-w-0">
          <FrameHeader>
            <FrameTitle>已绑定账号</FrameTitle>
          </FrameHeader>
          {!status.accounts.length && (
            <FramePanel>
              <small className="text-muted-foreground">暂未绑定微信账号</small>
            </FramePanel>
          )}
          {status.accounts.map((account) => (
            <FramePanel
              key={account.connectionId}
              className="flex min-w-0 flex-wrap items-center justify-between gap-2"
            >
              <div className="grid min-w-0 gap-1 wrap-anywhere">
                <span>{account.displayName}</span>
                <small className="text-muted-foreground">
                  {account.ownerHint} · {accountState[account.state] ?? '待核实'}
                </small>
              </div>
              <div className="ms-auto flex min-w-0 flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={accountBusy || paused || !secure}
                  aria-label={`重新授权${account.displayName}`}
                  onClick={() => void bind({ account, revision: status.revision })}
                >
                  重新授权
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={accountBusy}
                  aria-label={`解绑${account.displayName}`}
                  onClick={() => setUnbind({ account, revision: status.revision })}
                >
                  解绑
                </Button>
                <Switch
                  checked={account.enabled}
                  aria-label={`启用${account.displayName}`}
                  disabled={accountBusy || paused || account.state === 'expired'}
                  onCheckedChange={(value: boolean) =>
                    void manage(account.connectionId, value ? 'enable' : 'disable')
                  }
                />
              </div>
            </FramePanel>
          ))}
        </Frame>
      </div>
      <AlertDialog
        open={!!unbind}
        onOpenChange={(value: boolean) => {
          if (!value) setUnbind(undefined);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>解绑微信账号</AlertDialogTitle>
            <AlertDialogDescription className="wrap-anywhere">
              解绑后，{unbind?.account.displayName} 将无法再通过微信发送指令。再次使用需要重新扫码。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={stale || !!busy}
              onClick={() => {
                if (!unbind) return;
                setUnbind(undefined);
                void manage(unbind.account.connectionId, 'unbind', unbind.revision);
              }}
            >
              确认解绑
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Modal>
  );
}
