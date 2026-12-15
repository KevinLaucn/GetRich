import { useEffect, useState } from 'react';
import { Inbox } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { chatChannelNames } from '@/config/chat-channels';
import { requestAccountOperation, type SocialInboxConfiguration } from '@/services/http-client';
import { socialInboxError } from '@/features/chat/useSocialInbox';
import { SettingsGroup, SettingsRow } from '../components/SettingsGroup';

export function SocialInboxSettings() {
  const [config, setConfig] = useState<SocialInboxConfiguration>();
  const [selection, setSelection] = useState<string[]>([]);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void requestAccountOperation('socialInboxConfigurationRead', { signal: controller.signal }).then(
      (value) => {
        if (controller.signal.aborted) return;
        setConfig(value);
        setSelection(value.selectedAccountIds);
      },
      (reason: unknown) => {
        if (!controller.signal.aborted) setError(socialInboxError(reason));
      },
    );
    return () => controller.abort();
  }, [attempt]);
  const dirty = config && (selection.length !== config.selectedAccountIds.length ||
    selection.some((id) => !config.selectedAccountIds.includes(id)));
  const accounts = config?.accounts ?? [];
  const hiddenIds = selection.filter((id) => !accounts.some((account) => account.id === id));
  const unavailable = config?.accountsUnavailable;

  const reload = () => {
    setConfig(undefined);
    setError('');
    setSaved(false);
    setAttempt((value) => value + 1);
  };
  async function save() {
    if (!config?.revision || !dirty || busy) return;
    setBusy(true);
    setSaved(false);
    setError('');
    try {
      const next = await requestAccountOperation('socialInboxConfigurationUpdate', {
        body: { revision: config.revision, accountIds: selection },
      });
      setConfig(next);
      setSelection(next.selectedAccountIds);
      setSaved(true);
      if (!next.accounts.length) reload();
    } catch (reason: unknown) {
      setError(socialInboxError(reason));
    } finally {
      setBusy(false);
    }
  }

  return (
    <SettingsGroup id="social-inbox-accounts" title="聊天收件账号" icon={Inbox}>
      {!config && !error ? <SettingsRow title="正在读取已授权账号" loading /> : null}
      {unavailable && <SettingsRow title="暂时无法读取 Zernio 账号" />}
      {config && !unavailable && !accounts.length && !hiddenIds.length
        ? <SettingsRow title="暂无可接入的账号" description="在 Zernio 授权账号后，重新加载这里。" />
        : null}
      {accounts.map(({ id, label, channel }) => (
        <SettingsRow key={id} title={label} description={chatChannelNames[channel]}>
          <Switch
            aria-label={`接收 ${label} 的会话`}
            checked={selection.includes(id)}
            disabled={busy || (!selection.includes(id) && selection.length >= 8)}
            onCheckedChange={(on: boolean) => {
              setSaved(false);
              setSelection((previous) => on ? [...previous, id] : previous.filter((item) => item !== id));
            }}
          />
        </SettingsRow>
      ))}
      {hiddenIds.length > 0 && (
        <SettingsRow title={unavailable ? `${hiddenIds.length} 个已绑定账号未核实` : `${hiddenIds.length} 个已绑定账号已不可用`}>
          <Button variant="outline" size="sm" disabled={busy} onClick={() => setSelection((ids) => ids.filter((id) => !hiddenIds.includes(id)))}>
            {unavailable ? '清除绑定' : '移除不可用账号'}
          </Button>
        </SettingsRow>
      )}
      <SettingsRow title={error ? <span role="alert">{error}</span> : saved ? '已保存' : '仅同步选中的账号'}>
        {error || (config && !accounts.length && !dirty) ? (
          <Button variant="outline" size="sm" disabled={busy} onClick={reload}>重新加载</Button>
        ) : (
          <Button variant="outline" size="sm" disabled={!dirty || busy} onClick={() => void save()}>保存收件账号</Button>
        )}
      </SettingsRow>
    </SettingsGroup>
  );
}
