import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ExternalLink, RefreshCw } from 'lucide-react';
import { Modal } from '@/components/common/Modal';
import { Alert, AlertDescription } from '@/components/reui/alert';
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { WorkspaceSecretInput } from '@/components/common/WorkspaceSecretInput';
import { Switch } from '@/components/ui/switch';
import type { MetaIntegrationConfigurationResponse } from '@/services/http-client';
import {
  fetchMetaFacebookConfig,
  fetchMetaInstagramConfig,
  saveMetaFacebookConfig,
  saveMetaInstagramConfig,
  startMetaFacebookOAuth,
  startMetaInstagramOAuth,
} from '@/services/integrations/meta';
import { SettingsRow } from '../components/SettingsGroup';
import { desktopPlatform, getActiveDesktopServer, isDesktopRuntime } from '@/lib/platform';
import { getMemoryCacheScope, subscribeCacheScope } from '@/lib/query-client';

export type MetaChannelKind = 'facebook' | 'instagram';

export interface MetaChannelDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  channel: MetaChannelKind;
  onSaved?: () => void;
}

export function MetaChannelDialog({
  open,
  onOpenChange,
  channel,
  onSaved,
}: MetaChannelDialogProps) {
  const [config, setConfig] = useState<MetaIntegrationConfigurationResponse | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [appId, setAppId] = useState('');
  const [appSecret, setAppSecret] = useState('');
  const [verifyToken, setVerifyToken] = useState('');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [authorizing, setAuthorizing] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const scope = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope);
  const epoch = useRef(0);
  const readController = useRef<AbortController | null>(null);
  const writeBusy = useRef(false);
  const isFacebook = channel === 'facebook';
  const title = isFacebook
    ? 'Facebook Messenger 官方 API'
    : 'Instagram 官方 API（Instagram Login）';
  const requiredScopes = isFacebook
    ? 'pages_messaging, pages_manage_metadata, pages_read_engagement, pages_show_list'
    : 'instagram_business_basic, instagram_business_manage_messages';

  const loadConfig = useCallback(async (conflictMessage?: string) => {
    readController.current?.abort();
    const controller = new AbortController();
    readController.current = controller;
    const version = epoch.current;
    const current = () => !controller.signal.aborted && epoch.current === version && scope === getMemoryCacheScope();
    setLoading(true);
    setError('');
    setAppSecret('');
    setVerifyToken('');
    try {
      const data = isFacebook
        ? await fetchMetaFacebookConfig(controller.signal)
        : await fetchMetaInstagramConfig(controller.signal);
      if (!current()) return;
      setConfig(data);
      setEnabled(data.enabled);
      setAppId(data.appId ?? '');
      if (conflictMessage) setError(conflictMessage);
    } catch {
      if (!current()) return;
      setConfig(null);
      setError(conflictMessage ? conflictMessage + ' 暂无法读取最新配置，请重试。' : '暂时无法读取 Meta 官方接入配置，请稍后重试。');
    } finally {
      if (current()) setLoading(false);
    }
  }, [isFacebook, scope]);

  useEffect(() => {
    if (open) {
      epoch.current += 1;
      setConfig(null);
      setAppId('');
      setAppSecret('');
      setVerifyToken('');
      setNotice('');
      setError('');
      setLoading(true);
      setSaving(false);
      setAuthorizing(false);
      void loadConfig();
    }
    return () => { epoch.current += 1; readController.current?.abort(); };
  }, [open, loadConfig]);

  async function handleSave() {
    if (!config || writeBusy.current) return;
    writeBusy.current = true;
    const version = epoch.current;
    const current = () => epoch.current === version && scope === getMemoryCacheScope();
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const payload = {
        enabled,
        appId: appId.trim() || null,
        appSecret: appSecret.trim() || null,
        verifyToken: verifyToken.trim() || null,
        expectedRevision: config?.revision ?? null,
      };
      const updated = isFacebook
        ? await saveMetaFacebookConfig(payload)
        : await saveMetaInstagramConfig(payload);
      if (scope === getMemoryCacheScope()) onSaved?.();
      if (!current()) return;
      setConfig(updated);
      setAppSecret('');
      setVerifyToken('');
      setNotice('配置已加密保存。');
    } catch (reason) {
      if (!current()) return;
      const code = reason && typeof reason === 'object' && 'code' in reason ? String(reason.code) : '';
      if (['integration_changed', 'configuration_changed', 'save_conflict'].includes(code)) {
        await loadConfig('配置已在其他窗口更新，请核对最新配置后重新保存。');
      } else {
        setError('保存 Meta 配置失败，请检查表单或刷新后重试。');
      }
    } finally {
      writeBusy.current = false;
      if (current()) setSaving(false);
    }
  }

  async function handleAuthorize() {
    if (!config?.configured || !config.enabled || writeBusy.current) return;
    writeBusy.current = true;
    const version = epoch.current;
    const current = () => epoch.current === version && scope === getMemoryCacheScope();
    setAuthorizing(true);
    setError('');
    try {
      if (isDesktopRuntime()) {
        // The desktop's private HTTP cookie jar is not available to the
        // browser. Start and finish the OAuth intent in the same browser.
        const server = getActiveDesktopServer();
        if (!server) throw new Error('未连接到搞钱办服务器。');
        await desktopPlatform.openExternalUrl(new URL('/app/settings/chat', server).href);
        if (current()) setNotice('请在系统浏览器登录后，从聊天渠道设置发起并完成 Meta 授权。');
        return;
      }
      const res = isFacebook ? await startMetaFacebookOAuth() : await startMetaInstagramOAuth();
      if (!current()) return;
      const url = new URL(res.authorizeUrl);
      if (url.protocol !== 'https:') throw new Error('授权地址无效。');
      window.location.assign(url.href);
    } catch {
      if (current()) setError('请先保存有效的 App ID 与 App Secret，再发起官方 OAuth 授权。');
    } finally {
      writeBusy.current = false;
      if (current()) setAuthorizing(false);
    }
  }

  if (!open) return null;

  return (
    <Modal
      title={title}
      close={() => onOpenChange(false)}
      width="lg"
      footer={
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            关闭
          </Button>
          {!config && !loading && (
            <Button type="button" variant="outline" disabled={saving || authorizing}
              onClick={() => void loadConfig()}>重新读取配置</Button>
          )}
          <Button type="button" disabled={!config || loading || saving || authorizing} onClick={() => void handleSave()}>
            {saving ? '保存中…' : '保存配置'}
          </Button>
        </div>
      }
    >
      <div className="grid gap-4">
        <Frame>
          <FrameHeader>
            <FrameTitle>官方接入状态与权限边界</FrameTitle>
          </FrameHeader>
          <FramePanel className="grid gap-3">
            <SettingsRow
              title="启用该官方接入"
              description={`最小权限集：${requiredScopes}`}
            >
              <Switch
                checked={enabled}
                disabled={loading || saving}
                onCheckedChange={setEnabled}
                aria-label={`启用 ${title}`}
              />
            </SettingsRow>
            <SettingsRow
              title="已连接账号"
              description={
                config?.hasAccessToken
                  ? !config.enabled ? '已暂停，保留授权' : config.connectedAccounts > 0
                    ? `已验证 ${config.connectedAccounts} 个官方账号`
                    : '已授权，等待 Webhook 实际接收验证'
                  : '尚未完成官方 OAuth 授权或授权已过期'
              }
            >
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={loading || saving || authorizing || !config?.configured || !config.enabled}
                onClick={() => void handleAuthorize()}
              >
                <ExternalLink className="mr-1.5 size-3.5" />
                {config?.hasAccessToken ? '重新授权' : '连接 Meta 授权'}
              </Button>
            </SettingsRow>
            {config?.webhookUrl ? (
              <SettingsRow title="Webhook 回调地址" description={config.webhookUrl}>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={loading || saving || authorizing}
                  onClick={() => void loadConfig()}
                >
                  <RefreshCw className="size-3.5" />
                </Button>
              </SettingsRow>
            ) : null}
          </FramePanel>
        </Frame>

        <Frame>
          <FrameHeader>
            <FrameTitle>应用凭据（服务端加密保存）</FrameTitle>
          </FrameHeader>
          <FramePanel className="grid gap-3">
            <div className="grid gap-1.5">
              <label className="text-xs font-medium text-muted-foreground">App ID</label>
              <Input
                value={appId}
                onChange={(e) => setAppId(e.target.value)}
                placeholder="输入 Meta App ID"
                disabled={loading || saving}
              />
            </div>
            <div className="grid gap-1.5">
              <label className="text-xs font-medium text-muted-foreground">
                App Secret {config?.hasAppSecret ? '（已保存，留空表示不修改）' : ''}
              </label>
              <WorkspaceSecretInput
                id="metaAppSecret" label="App Secret"
                value={appSecret}
                onChange={setAppSecret}
                placeholder={config?.hasAppSecret ? '••••••••' : '输入 Meta App Secret'}
                disabled={loading || saving}
              />
            </div>
            <div className="grid gap-1.5">
              <label className="text-xs font-medium text-muted-foreground">
                Webhook Verify Token（首次配置必填）
              </label>
              <WorkspaceSecretInput
                id="metaVerifyToken" label="Webhook Verify Token"
                value={verifyToken}
                onChange={setVerifyToken}
                placeholder="用于 Meta Webhook GET 验证，已保存时留空保留"
                disabled={loading || saving}
              />
            </div>
          </FramePanel>
        </Frame>

        {error ? (
          <Alert variant="error">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}
        {notice ? (
          <Alert variant="success">
            <AlertDescription>{notice}</AlertDescription>
          </Alert>
        ) : null}
      </div>
    </Modal>
  );
}
