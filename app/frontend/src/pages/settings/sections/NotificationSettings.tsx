import { useEffect, useRef, useState } from 'react';
import { BellOff, Mail, Monitor } from 'lucide-react';
import { Badge } from '@/components/reui/badge';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { notify } from '@/components/common/notifications';
import { getMemoryCacheScope } from '@/lib/query-client';
import { isMailThreadId, mailThreadPath } from '@/config/page-paths';
import { navigateTo } from '@/lib/browser-navigation';
import {
  mailNotificationContent,
  newestMailNotification,
} from '../../../../../contracts/mail/notification-content.mjs';
import { quietHourOptions } from '@/services/notification-preferences';
import { inboxMailAccounts } from '@/features/mail/data/mail-accounts';
import { mailSeed } from '@/features/mail/data/mail-fixtures';
import { demoThreadRouteId } from '@/features/mail/mail-threads';
import { usesExampleData, usesLiveData } from '@/config/data-source';
import {
  canUseMailEndpoint,
  readMailContactPicture,
  readMailAccounts,
  readMailNotificationPreview,
} from '@/services/integrations/mail';
import { useCachedMailAccounts } from '@/features/mail/useAccountMailPreferences';
import { AccountChoice } from '../components/AccountChoice';
import {
  BrowserNotificationSettings,
  mailPreviewMessages,
  type MailPreviewResult,
} from '../components/BrowserNotificationSettings';
import { settingsSectionPath } from '../settings-sections';
import { SettingsGroup, SettingsRow } from '../components/SettingsGroup';
import { usesAccountApi } from '@/services/auth/account-session';
import {
  playNotificationSound,
  primeNotificationSound,
} from '@/services/browser-notifications';

import type { AccountMailPreferencesState, LocalProfile } from '@/app/App';

interface NotificationMailAccount {
  id: string;
  email: string;
  [key: string]: unknown;
}

interface LatestNotificationMail {
  threadId: string;
  accountId?: string;
  senderEmail?: string;
  fromEmail?: string;
  [key: string]: unknown;
}

export interface NotificationSettingsProps {
  profile: LocalProfile;
  updateNotificationPreferences: (patch: Partial<LocalProfile>) => Promise<boolean> | boolean;
  accountMailPreferences?: AccountMailPreferencesState & {
    pending?: boolean;
    error?: string;
  };
}

export function NotificationSettings({
  profile,
  updateNotificationPreferences,
  accountMailPreferences,
}: NotificationSettingsProps) {
  const [feedback, setFeedback] = useState<string>('');
  const [previewPending, setPreviewPending] = useState<boolean>(false);
  const previewRequest = useRef<AbortController | null>(null);
  const [previewState, setPreviewState] = useState<keyof typeof mailPreviewMessages>();
  const live = usesLiveData(profile) && canUseMailEndpoint();
  const example = usesExampleData(profile);
  const { accounts: liveAccounts } = useCachedMailAccounts<NotificationMailAccount>(live);

  const mailAccounts: readonly NotificationMailAccount[] = live
    ? liveAccounts
    : example
      ? (inboxMailAccounts as NotificationMailAccount[])
      : [];
  const scopeOptions = [
    { value: 'all', label: '所有账户' },
    ...mailAccounts
      .filter((account) => account?.id && account?.email)
      .map((account) => ({ value: account.id, label: account.email })),
  ];
  if (profile.mailNotificationScope && profile.mailNotificationScope !== 'all' &&
      !scopeOptions.some(({ value }) => value === profile.mailNotificationScope)) {
    scopeOptions.push({ value: profile.mailNotificationScope, label: '指定账户不可用' });
  }
  const scopeValue =
    profile.mailNotificationScope &&
    scopeOptions.some((option) => option.value === profile.mailNotificationScope)
      ? profile.mailNotificationScope
      : 'all';
  const mailEnabled = profile.mailNotificationsEnabled !== false;
  const chatEnabled = profile.chatNotificationsEnabled !== false;
  const taskEnabled = profile.taskNotificationsEnabled !== false;
  const anySourceEnabled = mailEnabled || chatEnabled || taskEnabled;
  const saving = usesAccountApi && (!accountMailPreferences?.ready || Boolean(accountMailPreferences.pending));

  useEffect(() => {
    const controller = new AbortController();
    previewRequest.current = controller;
    return () => {
      controller.abort();
      notify.dismiss('facai-notification-preview');
    };
  }, [mailEnabled, scopeValue, profile.mailNotificationPreview, profile.browserNotificationsEnabled]);

  const persist = async (patch: Partial<LocalProfile>): Promise<boolean> => {
    setFeedback('');
    const scopeKey = getMemoryCacheScope();
    const saved = await updateNotificationPreferences(patch);
    if (!saved && !usesAccountApi) notify.error({ title: '未能保存通知设置，请重试', scopeKey });
    return Boolean(saved);
  };
  const changeQuiet = (patch: Partial<LocalProfile>): void => {
    const next = { ...profile, ...patch };
    if (next.quietHoursEnabled && next.quietHoursStart === next.quietHoursEnd) {
      setFeedback('开始与结束时间不能相同。');
      return;
    }
    void persist(patch);
  };
  const loadLatestMail = async (): Promise<MailPreviewResult<LatestNotificationMail>> => {
    if (example) {
      const latest = mailSeed()[0];
      return latest ? {
        state: 'ready',
        mail: {
          ...latest,
          sender: latest.from,
          subject: latest.name,
          snippet: latest.body,
          threadId: demoThreadRouteId(latest),
        },
      } : { state: 'empty' };
    }
    if (!live) return { state: usesLiveData(profile) ? 'unsupported' : 'empty' };
    const scopeKey = getMemoryCacheScope();
    const signal = previewRequest.current?.signal;
    const current = () => !signal?.aborted && scopeKey === getMemoryCacheScope();
    try {
      const { accounts } = await readMailAccounts(signal);
      if (!current()) return { state: 'unavailable' };
      if (!accounts.length) return { state: 'not_connected' };
      const targets = accounts.filter(({ id }) => scopeValue === 'all' || scopeValue === id);
      if (!targets.length) return { state: 'scope_unavailable' };
      const results = await Promise.allSettled(
        targets.map(async ({ id }) => ({
          accountId: id,
          messages: ((await readMailNotificationPreview(id, signal)) as {
            messages?: Array<{ timestamp?: number } & Record<string, unknown>>;
          } | null)?.messages ?? [],
        })),
      );
      if (!current()) return { state: 'unavailable' };
      const latest = newestMailNotification(results) as LatestNotificationMail | null;
      if (latest) return { state: 'ready', mail: latest };
      return { state: results.some(({ status }) => status === 'rejected') ? 'unavailable' : 'empty' };
    } catch (error) {
      return {
        state: error && typeof error === 'object' && 'code' in error && error.code === 'mail_not_connected'
          ? 'not_connected' : 'unavailable',
      };
    }
  };
  const previewLatestMail = async (): Promise<void> => {
    if (previewPending) return;
    const scopeKey = getMemoryCacheScope();
    const signal = previewRequest.current?.signal;
    const current = () => !signal?.aborted && scopeKey === getMemoryCacheScope();
    setPreviewPending(true);
    setPreviewState(undefined);
    try {
      const result = await loadLatestMail();
      if (!current()) return;
      if (result.state !== 'ready') {
        setPreviewState(result.state);
        return;
      }
      const latest = result.mail;
      const { threadId } = latest;
      const showContent = profile.mailNotificationPreview !== false;
      const senderEmail = latest.senderEmail ?? latest.fromEmail ?? '';
      let avatarSrc: string | undefined;
      if (showContent && live && latest.accountId && senderEmail) {
        avatarSrc = await readMailContactPicture(latest.accountId, senderEmail, signal)
          .then((res: { source?: string | null; url?: string | null } | null) => res?.url || undefined)
          .catch(() => undefined);
      }
      if (!current()) return;
      const { title, subtitle, description } = mailNotificationContent(profile, latest);
      if (profile.mailNotificationSound === true) {
        primeNotificationSound();
        playNotificationSound();
      }
      notify.show({
        id: 'facai-notification-preview',
        scopeKey,
        event: 'mailReceived',
        source: 'mail',
        tone: 'info',
        title,
        subtitle,
        preview: description,
        email: showContent ? senderEmail : '',
        avatarSrc,
        href: isMailThreadId(threadId) ? mailThreadPath(threadId) : undefined,
        linkLabel: subtitle ? `打开邮件线程：${subtitle}` : '打开邮件线程',
      });
    } catch {
      if (current()) setPreviewState('unavailable');
    } finally {
      setPreviewPending(false);
    }
  };
  return (
    <div className="grid gap-4">
      <SettingsGroup id="notification-sources" title="通知来源" icon={Mail}>
        <SettingsRow
          title="新邮件通知"
          labelFor="mail-notifications-toggle"
          description="工作台打开期间，收到新邮件时按下方偏好提醒。"
        >
          <Switch
            id="mail-notifications-toggle"
            aria-label="新邮件通知"
            checked={mailEnabled}
            disabled={saving}
            onCheckedChange={(mailNotificationsEnabled: boolean) => persist({ mailNotificationsEnabled })}
          />
        </SettingsRow>
        <SettingsRow
          title="邮件通知范围"
          description="选择哪些邮箱账户的新邮件触发通知。"
        >
          <AccountChoice
            label="邮件通知范围"
            options={scopeOptions}
            value={scopeValue}
            disabled={saving || !mailEnabled}
            onChange={(mailNotificationScope) => persist({ mailNotificationScope })}
          />
        </SettingsRow>
        <SettingsRow
          title="Chat 私信通知"
          labelFor="chat-notifications-toggle"
          description="收到已启用社媒渠道的新入站私信时提醒。"
        >
          <Switch
            id="chat-notifications-toggle"
            aria-label="Chat 私信通知"
            checked={chatEnabled}
            disabled={saving}
            onCheckedChange={(chatNotificationsEnabled: boolean) => persist({ chatNotificationsEnabled })}
          />
        </SettingsRow>
        <SettingsRow
          title="任务提醒"
          labelFor="task-notifications-toggle"
          description="待办任务达到您设置的提醒时间时发送提醒。"
        >
          <Switch
            id="task-notifications-toggle"
            aria-label="任务提醒"
            checked={taskEnabled}
            disabled={saving}
            onCheckedChange={(taskNotificationsEnabled: boolean) => persist({ taskNotificationsEnabled })}
          />
        </SettingsRow>
        <SettingsRow
          title="通知提示音"
          labelFor="mail-notification-sound"
          description="收到新消息通知时播放提示音。"
        >
          <div className="flex items-center justify-end gap-3">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="cursor-pointer"
              disabled={!anySourceEnabled}
              onClick={() => {
                primeNotificationSound();
                playNotificationSound();
              }}
            >
              试听
            </Button>
            <Switch
              id="mail-notification-sound"
              aria-label="通知提示音"
              disabled={saving || !anySourceEnabled}
              checked={profile.mailNotificationSound === true}
              onCheckedChange={(mailNotificationSound: boolean) => {
                if (mailNotificationSound) primeNotificationSound();
                return persist({ mailNotificationSound });
              }}
            />
          </div>
        </SettingsRow>
      </SettingsGroup>
      <SettingsGroup
        id="notification-quiet"
        title="免打扰与内容预览"
        description="邮件、私信和任务共用这些设置。免打扰按当前设备时间生效，可跨午夜。"
        icon={BellOff}
      >
        <SettingsRow
          title="通知内容预览"
          labelFor="mail-notification-preview"
          description="开启后显示发件人/联系人、标题和摘要；关闭后仅提示通用消息。"
        >
          <div className="flex items-center justify-end gap-3">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!mailEnabled || previewPending}
              onClick={previewLatestMail}
            >
              预览
            </Button>
            <Switch
              id="mail-notification-preview"
              aria-label="通知内容预览"
              disabled={saving || !anySourceEnabled}
              checked={profile.mailNotificationPreview !== false}
              onCheckedChange={(mailNotificationPreview: boolean) => persist({ mailNotificationPreview })}
            />
          </div>
          {previewState && (
            <div className="flex flex-wrap items-center justify-end gap-2">
              <small role="status" className="text-muted-foreground">{mailPreviewMessages[previewState]}</small>
              {previewState === 'not_connected' && (
                <Button variant="outline" size="sm" nativeButton={false}
                  render={<a href={settingsSectionPath('mail')} onClick={(event) => {
                    event.preventDefault();
                    navigateTo(settingsSectionPath('mail'));
                  }} />}>配置邮箱</Button>
              )}
            </div>
          )}
        </SettingsRow>
        <SettingsRow
          title="启用免打扰"
          labelFor="quiet-hours-toggle"
          description="时段内隐藏未读数量和圆点，并暂停桌面通知和提示音；结束后恢复。"
        >
          <Switch
            id="quiet-hours-toggle"
            aria-label="启用免打扰"
            checked={profile.quietHoursEnabled}
            disabled={saving}
            onCheckedChange={(quietHoursEnabled: boolean) => changeQuiet({ quietHoursEnabled })}
          />
        </SettingsRow>
        <SettingsRow title="开始时间">
          <AccountChoice
            label="开始时间"
            options={quietHourOptions}
            value={profile.quietHoursStart ?? '22:00'}
            disabled={saving}
            onChange={(quietHoursStart) => changeQuiet({ quietHoursStart })}
          />
        </SettingsRow>
        <SettingsRow title="结束时间">
          <AccountChoice
            label="结束时间"
            options={quietHourOptions}
            value={profile.quietHoursEnd ?? '08:00'}
            disabled={saving}
            onChange={(quietHoursEnd) => changeQuiet({ quietHoursEnd })}
          />
        </SettingsRow>
      </SettingsGroup>
      {(feedback || accountMailPreferences?.error) && <small role="status">{feedback || accountMailPreferences?.error}</small>}
      <SettingsGroup id="notification-delivery" title="系统通知" icon={Monitor}>
        <BrowserNotificationSettings profile={profile} updateProfile={persist} disabled={saving} loadLatestMail={loadLatestMail} />
        <SettingsRow title="邮件摘要" description="目前不发送定期汇总邮件。">
          <Badge variant="outline">未接入</Badge>
        </SettingsRow>
      </SettingsGroup>
    </div>
  );
}
