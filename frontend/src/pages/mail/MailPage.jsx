import { MailWorkspace } from '@/features/mail/MailWorkspace';
import { Modal } from '@/components/common/Modal';
import { usesEmptyData, usesExampleData, usesLiveData } from '@/config/data-source';
import { LiveMailWorkspace } from '@/features/mail/LiveMailWorkspace';
import { canUseLocalNylasEndpoint } from '@/services/integrations/nylas';
import { navigateTo } from '@/lib/browser-navigation';
import { workspaceSettingsPath } from '@/config/page-paths';

export function MailPage({ tab, selectTab, onContactChange, suppressUnreadHints, profile, accountMailPreferences }) {
  const example = usesExampleData(profile);
  const local = canUseLocalNylasEndpoint();
  const live = usesLiveData(profile);
  const showUnreadCount = !suppressUnreadHints;
  const workspace = (sourceNotice) => (
    <MailWorkspace
      view={tab}
      selectView={selectTab}
      Modal={Modal}
      onContactChange={onContactChange}
      showUnreadCount={showUnreadCount}
      notificationProfile={profile}
      example={example}
      sourceNotice={sourceNotice}
      onConnectAccount={live && local ? () => navigateTo(workspaceSettingsPath('mail')) : undefined}
    />
  );
  if (live && local)
    return (
      <LiveMailWorkspace
        view={tab}
        selectView={selectTab}
        onContactChange={onContactChange}
        renderEmpty={workspace}
        showUnreadCount={showUnreadCount}
        remoteImages={
          accountMailPreferences?.preferences.mailRemoteImagesMode ??
          (accountMailPreferences?.preferences.mailRemoteImagesEnabled === true ? 'always' : 'manual')
        }
        blockTrackers={accountMailPreferences?.preferences.mailBlockTrackersEnabled !== false}
        showTracking={accountMailPreferences?.preferences.mailOpenTrackingEnabled === true}
        sendPreferences={{
          defaultSendAccount: accountMailPreferences?.preferences.mailDefaultSendAccount ?? 'primary',
          defaultReplyMode: accountMailPreferences?.preferences.mailDefaultReplyMode ?? 'reply',
          undoSendSeconds: accountMailPreferences?.preferences.mailUndoSendSeconds ?? 5,
          autoArchiveOnSend: accountMailPreferences?.preferences.mailAutoArchiveOnSend !== false,
        }}
        blockedSenders={accountMailPreferences?.preferences.mailBlockedSenders ?? []}
        onUpdateBlockedSenders={accountMailPreferences?.ready
          ? (mailBlockedSenders) => accountMailPreferences.update({ mailBlockedSenders })
          : undefined}
      />
    );
  return workspace(
    usesEmptyData(profile) || example
      ? undefined
      : '请在 Mac mini 本机打开邮件，局域网预览不读取真实邮件。',
  );
}
