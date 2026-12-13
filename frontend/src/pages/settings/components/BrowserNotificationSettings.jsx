import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import {
  browserNotificationState,
  requestBrowserNotifications,
  showBrowserNotification,
} from '@/services/browser-notifications';
import { SettingsRow } from './SettingsGroup';

const switchId = 'browser-notification-toggle';
const descriptions = {
  insecure: '请通过 HTTPS 或本机地址打开工作台，以启用桌面通知。',
  unsupported: '当前浏览器不支持桌面通知。',
  denied: '浏览器已阻止通知，请在此站点的权限设置中改为允许。',
};

export function BrowserNotificationSettings({ profile, updateProfile }) {
  const [permission, setPermission] = useState(browserNotificationState);
  const [pending, setPending] = useState(false);
  const [feedback, setFeedback] = useState('');

  useEffect(() => {
    const refresh = () => setPermission(browserNotificationState());
    let watch;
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
  const change = async (next) => {
    setFeedback('');
    if (!next) {
      if (!updateProfile({ browserNotificationsEnabled: false })) {
        setFeedback('未能保存，请重试。');
      }
      return;
    }
    setPending(true);
    try {
      const result = await requestBrowserNotifications();
      setPermission(browserNotificationState());
      if (result === 'granted') {
        if (!updateProfile({ browserNotificationsEnabled: true })) {
          setFeedback('未能保存，请重试。');
        }
      } else if (result === 'default') {
        setFeedback('未授予通知权限。');
      }
    } catch {
      setFeedback('无法请求通知权限，请检查浏览器设置。');
    } finally {
      setPending(false);
    }
  };

  const test = () => {
    const result = showBrowserNotification(profile, '搞钱办', {
      body: '这是一条测试通知。',
      tag: 'facai-notification-test',
    });
    setPermission(browserNotificationState());
    setFeedback(
      result === 'requested'
        ? '已请求显示测试通知。'
        : result === 'quiet'
          ? '免打扰时段内不发送通知。'
          : '未能显示测试通知，请检查通知权限。',
    );
  };

  return (
    <SettingsRow
      title="桌面通知"
      labelFor={switchId}
      description={descriptions[permission] ?? '允许工作台在此设备显示系统通知。'}
    >
      <div className="flex items-center justify-end gap-3">
        {enabled && (
          <Button type="button" variant="outline" size="sm" onClick={test}>
            发送测试通知
          </Button>
        )}
        <Switch
          id={switchId}
          aria-label="桌面通知"
          checked={enabled}
          disabled={pending || Boolean(descriptions[permission])}
          onCheckedChange={change}
        />
      </div>
      {feedback && (
        <small role="status" className="block text-muted-foreground">
          {feedback}
        </small>
      )}
    </SettingsRow>
  );
}
