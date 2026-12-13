import { useState } from 'react';
import { Bell, BellOff, Info, Monitor } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert';
import { Badge } from '@/components/reui/badge';
import { Switch } from '@/components/ui/switch';
import {
  mailAccountUnreadEnabled,
  quietHourOptions,
  setMailAccountUnread,
} from '@/services/notification-preferences';
import { inboxMailAccounts } from '@/features/mail/data/mail-accounts';
import { usesExampleData } from '@/config/data-source';
import { AccountChoice } from '../components/AccountChoice';
import { BrowserNotificationSettings } from '../components/BrowserNotificationSettings';
import { SettingsGroup, SettingsRow } from '../components/SettingsGroup';

export function NotificationSettings({ profile, updateProfile }) {
  const [feedback, setFeedback] = useState('');
  const persist = (patch) => setFeedback(updateProfile(patch) ? '偏好已保存' : '未能保存，请重试');
  const changeQuiet = (patch) => {
    const next = { ...profile, ...patch };
    if (next.quietHoursEnabled && next.quietHoursStart === next.quietHoursEnd) {
      setFeedback('开始与结束时间不能相同。');
      return;
    }
    persist(patch);
  };
  return (
    <div className="grid gap-4">
      <SettingsGroup
        id="notification-unread"
        title="工作台提示"
        description="关闭提醒不会影响收信，也不会把消息标为已读。"
        icon={Bell}
      >
        <SettingsRow
          title="邮件未读数量"
          labelFor="mail-unread-hints"
          description="显示收件箱和未读文件夹的数字。"
        >
          <Switch
            id="mail-unread-hints"
            aria-label="邮件未读数量"
            checked={profile.mailUnreadHintsEnabled !== false}
            onCheckedChange={(mailUnreadHintsEnabled) => persist({ mailUnreadHintsEnabled })}
          />
        </SettingsRow>
        {(usesExampleData(profile) ? inboxMailAccounts : []).map(({ id, email }) => (
          <SettingsRow
            key={id}
            title={email}
            labelFor={`mail-unread-${id}`}
            description="此邮箱的未读邮件计入提醒。"
          >
            <Switch
              id={`mail-unread-${id}`}
              aria-label={`${email} 的未读提示`}
              disabled={profile.mailUnreadHintsEnabled === false}
              checked={mailAccountUnreadEnabled(profile, id)}
              onCheckedChange={(enabled) => persist(setMailAccountUnread(profile, id, enabled))}
            />
          </SettingsRow>
        ))}
        <SettingsRow
          title="会话未读圆点"
          labelFor="chat-unread-hints"
          description="在聊天会话列表中标示未读消息。"
        >
          <Switch
            id="chat-unread-hints"
            aria-label="会话未读圆点"
            checked={profile.chatUnreadHintsEnabled !== false}
            onCheckedChange={(chatUnreadHintsEnabled) => persist({ chatUnreadHintsEnabled })}
          />
        </SettingsRow>
      </SettingsGroup>
      <SettingsGroup
        id="notification-quiet"
        title="免打扰"
        description="按当前设备时间，可跨午夜。"
        icon={BellOff}
      >
        <SettingsRow
          title="启用免打扰"
          labelFor="quiet-hours-toggle"
          description="时段内暂时隐藏未读数量和圆点，并暂停桌面通知；结束后恢复。"
        >
          <Switch
            id="quiet-hours-toggle"
            aria-label="启用免打扰"
            checked={profile.quietHoursEnabled}
            onCheckedChange={(quietHoursEnabled) => changeQuiet({ quietHoursEnabled })}
          />
        </SettingsRow>
        <SettingsRow title="开始时间">
          <AccountChoice
            label="开始时间"
            options={quietHourOptions}
            value={profile.quietHoursStart}
            onChange={(quietHoursStart) => changeQuiet({ quietHoursStart })}
          />
        </SettingsRow>
        <SettingsRow title="结束时间">
          <AccountChoice
            label="结束时间"
            options={quietHourOptions}
            value={profile.quietHoursEnd}
            onChange={(quietHoursEnd) => changeQuiet({ quietHoursEnd })}
          />
        </SettingsRow>
      </SettingsGroup>
      {feedback && <small role="status">{feedback}</small>}
      <SettingsGroup id="notification-delivery" title="外部通知" icon={Monitor}>
        <BrowserNotificationSettings profile={profile} updateProfile={updateProfile} />
        <SettingsRow title="邮件摘要" description="目前不发送定期汇总邮件。">
          <Badge variant="outline">未接入</Badge>
        </SettingsRow>
      </SettingsGroup>
      <Alert role="note">
        <Info aria-hidden="true" />
        <AlertTitle>只在当前浏览器生效</AlertTitle>
        <AlertDescription>
          偏好不会同步到别的设备，也不会修改邮箱服务商的通知设置。
        </AlertDescription>
      </Alert>
    </div>
  );
}
