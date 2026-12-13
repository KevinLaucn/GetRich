import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

const callbacks = {
  registered: '回调地址已登记',
  missing: '请在 Nylas 控制台登记以下回调地址',
  unknown: '暂时无法确认回调地址',
};
const managedCallbacks = {
  registered: callbacks.registered,
  missing: '回调地址未登记，请联系管理员在 Nylas 控制台配置。',
  unknown: '添加邮箱时会验证回调地址。',
};
const environments = { sandbox: '沙盒', staging: '预发布', production: '生产' };

export function NylasConnectionStatus({
  metadata,
  callbackUrl,
  configured,
  onAuthorize,
  busy,
  managed = false,
}) {
  if (!metadata) return null;
  const accounts = configured?.accounts ?? [];
  const count = accounts.length;
  const callbackDetails = (
    <div className="flex flex-col gap-1">
      <p className="text-xs text-muted-foreground">
        {count > 0 && metadata.callback !== 'registered'
          ? '现有邮箱已授权；添加新邮箱时会重新验证回调。'
          : (managed ? managedCallbacks : callbacks)[metadata.callback]}
      </p>
      {!managed && callbackUrl && (
        <Input aria-label="OAuth 回调地址" value={callbackUrl} readOnly />
      )}
    </div>
  );
  return (
    <Frame spacing="default">
      <FrameHeader>
        <FrameTitle>{managed ? '邮箱账号' : 'Nylas 应用'}</FrameTitle>
      </FrameHeader>
      <FramePanel className="flex flex-col gap-3">
        {!managed && (
          <dl className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-muted-foreground">
            <div>
              <dt>应用 ID</dt>
              <dd className="break-all font-medium text-foreground">{metadata.applicationId}</dd>
            </div>
            {metadata.environment && (
              <div>
                <dt>环境</dt>
                <dd className="font-medium text-foreground">
                  {environments[metadata.environment]}
                </dd>
              </div>
            )}
          </dl>
        )}
        {!managed && callbackDetails}
        {configured && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 text-sm">
              <p>{count ? `已授权 ${count} 个邮箱` : '尚未授权邮箱'}</p>
              {accounts.map(({ email, provider }, i) => (
                <p className="break-all text-xs text-muted-foreground" key={i}>
                  {email || provider || '已授权邮箱'}
                </p>
              ))}
            </div>
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onAuthorize}>
              添加邮箱
            </Button>
          </div>
        )}
        {managed && callbackDetails}
      </FramePanel>
    </Frame>
  );
}
