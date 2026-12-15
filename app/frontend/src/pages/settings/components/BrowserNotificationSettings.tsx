import { useEffect, useState } from 'react';
import type { LocalProfile } from '@/app/App';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import {
  browserNotificationState,
  requestBrowserNotifications,
  showBrowserNotification,
} from '@/services/browser-notifications';
import {
  activeMailPush, disableMailPush, prepareMailPush, subscribeMailPush, testMailPush,
} from '@/services/mail-web-push';
import { mailNotificationContent } from '../../../../../contracts/mail/notification-content.mjs';
import { mailThreadPath } from '@/config/page-paths';
import { quietHoursActive } from '@/services/notification-preferences';
import { SettingsRow } from './SettingsGroup';
import { settingsSectionPath } from '../settings-sections';

interface LatestMailRecord {
  threadId: string;
  [key: string]: unknown;
}

export const mailPreviewMessages = {
  not_connected: '还没有连接邮箱。',
  empty: '当前收件箱暂无可预览的邮件。',
  scope_unavailable: '所选邮箱已不可用，请重新选择通知范围。',
  unavailable: '暂时读不到最新邮件，请重试。',
  unsupported: '请从正式 HTTPS 地址或本机预览读取真实邮件。',
} as const;

export type MailPreviewResult<T extends LatestMailRecord = LatestMailRecord> =
  | { state: 'ready'; mail: T }
  | { state: keyof typeof mailPreviewMessages };

export interface BrowserNotificationSettingsProps {
  profile: LocalProfile;
  updateProfile: (patch: Partial<LocalProfile>) => Promise<boolean> | boolean;
  loadLatestMail: () => Promise<MailPreviewResult>;
  disabled?: boolean;
}

const switchId = 'browser-notification-toggle';
const descriptions: Record<string, string | undefined> = {
  insecure: '请通过 HTTPS 或本机地址打开工作台，以启用桌面通知。',
  unsupported: '当前浏览器不支持桌面通知。',
  denied: '浏览器已阻止通知，请在此站点的权限设置中改为允许。',
};

export function BrowserNotificationSettings({
  profile,
  updateProfile,
  loadLatestMail,
  disabled = false,
}: BrowserNotificationSettingsProps) {
  const [permission, setPermission] = useState<string>(browserNotificationState);
  const [pending, setPending] = useState<boolean>(false);
  const [feedback, setFeedback] = useState<string>('');
  const [pushAvailable, setPushAvailable] = useState<boolean>(false);
  const [pushActive, setPushActive] = useState<boolean>(false);
  const [pushChecked, setPushChecked] = useState(false);
  const [needsMailbox, setNeedsMailbox] = useState(false);

  useEffect(() => {
    let disposed = false;
    const refreshPush = async (): Promise<void> => {
      try {
        const reg = await prepareMailPush();
        const active = reg ? await activeMailPush() : false;
        if (!disposed) { setPushAvailable(Boolean(reg)); setPushActive(active); }
      } catch {
        if (!disposed) { setPushAvailable(false); setPushActive(false); }
      } finally {
        if (!disposed) setPushChecked(true);
      }
    };
    void refreshPush();
    window.addEventListener('focus', refreshPush);
    return () => { disposed = true; window.removeEventListener('focus', refreshPush); };
  }, []);

  useEffect(() => {
    const refresh = (): void => {
      const next = browserNotificationState();
      setPermission(next);
    };
    let watch: PermissionStatus | undefined;
    let disposed = false;
    const state = browserNotificationState();
    if (navigator.permissions && state !== 'insecure' && state !== 'unsupported') {
      navigator.permissions
        .query({ name: 'notifications' })
        .then((status) => {
          if (disposed) return;
          watch = status;
          watch.addEventListener('change', refresh);
          refresh();
        })
        .catch(() => {});
    }
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      disposed = true;
      watch?.removeEventListener('change', refresh);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, []);

  const enabled = permission === 'granted' && profile.browserNotificationsEnabled === true;
  const turnOnPush = async (): Promise<void> => {
    if (!pushAvailable) return;
    try {
      if (await subscribeMailPush()) setPushActive(true);
    } catch {
      setFeedback('桌面通知已开启，后台推送未订阅。可点「启用后台通知」重试。');
    }
  };
  const enablePush = async (): Promise<void> => {
    setPending(true);
    setFeedback('');
    try { await turnOnPush(); }
    finally { setPending(false); }
  };
  const change = async (next: boolean): Promise<void> => {
    setFeedback('');
    setPending(true);
    try {
      if (!next) {
        if (!await updateProfile({ browserNotificationsEnabled: false })) {
          setFeedback('未能保存，请重试。');
          return;
        }
        setPushActive(false);
        await disableMailPush();
        return;
      }
      const result = await requestBrowserNotifications();
      setPermission(browserNotificationState());
      if (result === 'granted') {
        if (!await updateProfile({ browserNotificationsEnabled: true })) {
          setFeedback('未能保存，请重试。');
          return;
        }
        await turnOnPush();
      } else if (result === 'default') {
        setFeedback('未授予通知权限。');
      }
    } catch {
      setFeedback(next ? '无法请求通知权限，请检查浏览器设置。' : '桌面通知已关闭，但未能清理本设备的订阅。');
    } finally {
      setPending(false);
    }
  };

  const test = async (): Promise<void> => {
    setFeedback('');
    setNeedsMailbox(false);
    if (pushActive) {
      setPending(true);
      try {
        const result = await testMailPush();
        if (result === 'quiet') setFeedback('免打扰时段内不发送通知。');
        else if (result === 'empty') setFeedback('当前收件箱暂无邮件。');
        else if (result === 'not_received') setFeedback('浏览器没收到测试通知，请检查网络后重试。');
        else if (result === 'display_failed') setFeedback('无法显示通知，请检查浏览器和系统的通知权限。');
      } catch {
        setFeedback('未能发送后台测试通知，请重新启用后台通知。');
        setPushActive(await activeMailPush());
      } finally { setPending(false); }
      return;
    }
    if (quietHoursActive(profile)) {
      setFeedback('免打扰时段内不发送通知。');
      return;
    }
    setPending(true);
    try {
      const preview = await loadLatestMail();
      if (preview.state !== 'ready') {
        setNeedsMailbox(preview.state === 'not_connected');
        setFeedback(mailPreviewMessages[preview.state]);
        return;
      }
      const latest = preview.mail;
      const { title, body } = mailNotificationContent(profile, latest);
      const result = showBrowserNotification(
        profile,
        title,
        {
          body,
          tag: 'facai-notification-test',
          ...({ renotify: true } as Partial<NotificationOptions>),
        },
        globalThis,
        mailThreadPath(latest.threadId),
      );
      if (result !== 'requested') setFeedback('未能显示测试通知，请检查通知权限。');
    } catch {
      setFeedback('暂时读不到最新邮件，请重试。');
    } finally {
      setPermission(browserNotificationState());
      setPending(false);
    }
  };

  return (
    <SettingsRow
      title="桌面通知"
      labelFor={switchId}
      description={descriptions[permission] ??
        (enabled && pushChecked && !pushActive
          ? '本设备未启用后台推送，切走或关闭工作台后不会收到邮件通知。'
          : undefined)}
    >
      <div className="flex flex-wrap items-center gap-2 @sm:justify-end">
        {enabled && pushAvailable && !pushActive && (
          <Button type="button" variant="outline" size="sm" disabled={disabled || pending} onClick={enablePush}>
            启用后台通知
          </Button>
        )}
        {enabled && (
          <Button type="button" variant="outline" size="sm" disabled={disabled || pending} onClick={test}>
            发送测试通知
          </Button>
        )}
        <Switch
          id={switchId}
          aria-label="桌面通知"
          checked={enabled}
          disabled={disabled || pending || Boolean(descriptions[permission])}
          onCheckedChange={change}
        />
      </div>
      {feedback && (
        <div className="flex flex-wrap items-center justify-end gap-2">
          <small role="status" className="text-muted-foreground">{feedback}</small>
          {needsMailbox && (
            <Button variant="outline" size="sm" nativeButton={false}
              render={<a href={settingsSectionPath('mail')} />}>配置邮箱</Button>
          )}
        </div>
      )}
    </SettingsRow>
  );
}
