import { useState } from 'react';
import { Modal } from '@/components/common/Modal';
import { Button } from '@/components/ui/button';
import { integrationStatuses } from '@/services/integrations/connection-state';
import { IntegrationCard } from './IntegrationCard';

const connectionMessages = {
  not_configured: '尚未在服务器配置 API Key。',
  invalid_key: 'Zernio 拒绝了此 API Key，请检查或重新授权。',
  insufficient_access: '此 API Key 权限不足，需要重新授权。',
  billing_required: 'Zernio 要求先处理工作区的账单状态或重新授权。',
  rate_limited: 'Zernio 请求过于频繁，请稍后重试。',
  unavailable: '暂时无法验证 Zernio 连接。',
  login_required: '请重新登录搞钱办后再测试。',
  admin_required: '仅超级管理员可测试此连接。',
  disabled: '当前环境未启用连接检测。',
};

export function ZernioIntegrationCard({ app, live, isSuperAdmin, entry }) {
  const [open, setOpen] = useState(false);
  const canTest = live && isSuperAdmin;
  const pending = canTest && entry?.pending === true;
  const result = canTest ? entry?.data ?? (entry?.error ? { state: 'unavailable' } : null) : null;
  const verified = result?.state === 'verified';
  const needsReauth = app.connectionStatus === 'auth_expired';
  const testConnection = () => integrationStatuses.refresh('zernio', { force: true });
  const close = () => setOpen(false);

  const statusDetail = !live
    ? '切换到真实数据后可测试连接'
    : !isSuperAdmin
      ? '仅超级管理员可检测'
      : pending
      ? '正在检测连接状态…'
      : verified
        ? result.reconnectCount > 0
          ? `${result.reconnectCount} 个社媒账号需重新授权`
          : `已连接 ${result.connectedCount ?? 0} 个社媒账号`
        : result
          ? (connectionMessages[result.state] ?? undefined)
          : undefined;

  return (
    <>
      <IntegrationCard
        app={app}
        statusDetail={statusDetail}
        connectionControls={
          <>
            <Button type="button" variant="outline" size="sm" onClick={() => setOpen(true)}>
              {needsReauth ? '重新授权' : '连接详情'}
            </Button>
          </>
        }
      />
      {open && (
        <Modal
          title={needsReauth ? 'Zernio 重新授权' : 'Zernio 连接详情'}
          close={close}
          headerVariant="gradient"
        >
          <div className="grid gap-3 p-4">
            {verified ? (
              <div role="status" className="grid gap-1">
                <p>
                  {result.reconnectCount > 0
                    ? `存在 ${result.reconnectCount} 个社媒账号授权过期，请前往 Zernio 控制台重新授权。`
                    : `API 连接正常，可见 ${result.accountCount} 个账号。`}
                </p>
                {result.accountCount ? (
                  <p className="text-muted-foreground">
                    {result.connectedCount} 个已连接，{result.reconnectCount} 个需重新授权
                    {result.parkedCount > 0 ? `，${result.parkedCount} 个已暂停` : ''}。
                  </p>
                ) : (
                  <p className="text-muted-foreground">可到 Zernio 后台连接社媒账号。</p>
                )}
              </div>
            ) : (
              <p role="status" className="text-muted-foreground">
                {!live
                  ? '切换到真实数据后可测试连接。'
                  : !isSuperAdmin
                    ? connectionMessages.admin_required
                    : pending
                    ? '正在测试连接…'
                    : result
                      ? (connectionMessages[result.state] ?? connectionMessages.unavailable)
                      : 'API Key 由服务器管理。测试仅查询账号状态。'}
              </p>
            )}
            <div className="flex justify-end gap-2">
              {needsReauth && (
                <Button
                  type="button"
                  size="sm"
                  nativeButton={false}
                  render={
                    <a href="https://zernio.com" target="_blank" rel="noopener noreferrer" />
                  }
                >
                  前往 Zernio 重新授权
                </Button>
              )}
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={testConnection}
                disabled={!canTest || pending}
              >
                {pending ? '检测中…' : '测试连接'}
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </>
  );
}
