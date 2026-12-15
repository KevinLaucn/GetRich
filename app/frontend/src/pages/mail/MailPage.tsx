import type { AccountMailPreferencesState, LocalProfile, WorkspaceRecord } from '@/app/App';
import { MailWorkspace } from '@/features/mail/MailWorkspace';
import { Modal } from '@/components/common/Modal';
import { usesEmptyData, usesExampleData, usesLiveData } from '@/config/data-source';
import { LiveMailWorkspace } from '@/features/mail/LiveMailWorkspace';
import { canUseLocalNylasEndpoint } from '@/services/integrations/nylas';
import { navigateTo } from '@/lib/browser-navigation';
import { workspaceSettingsPath } from '@/config/page-paths';

export interface MailPageProps {
  tab: string;
  selectTab: (view: string) => void;
  onContactChange: (contact: WorkspaceRecord | null) => void;
  suppressUnreadHints: boolean;
  profile: LocalProfile;
  accountMailPreferences?: AccountMailPreferencesState;
}

export function MailPage({
  tab,
  selectTab,
  onContactChange,
  suppressUnreadHints,
  profile,
  accountMailPreferences,
}: MailPageProps) {
  const example = usesExampleData(profile);
  const local = canUseLocalNylasEndpoint();
  const live = usesLiveData(profile);
  const showUnreadCount = !suppressUnreadHints;
  const workspace = (sourceNotice?: string) => (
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
  const prefs = accountMailPreferences?.preferences;
  const remoteImages =
    prefs?.mailRemoteImagesMode === 'always' ||
    prefs?.mailRemoteImagesMode === 'never' ||
    prefs?.mailRemoteImagesMode === 'manual'
      ? prefs.mailRemoteImagesMode
      : prefs?.mailRemoteImagesEnabled === true
        ? 'always'
        : 'manual';
  const defaultSendAccount =
    typeof prefs?.mailDefaultSendAccount === 'string' ? prefs.mailDefaultSendAccount : 'primary';
  const defaultReplyMode = prefs?.mailDefaultReplyMode === 'replyAll' ? 'replyAll' : 'reply';
  const undoSendSeconds =
    typeof prefs?.mailUndoSendSeconds === 'number' ? prefs.mailUndoSendSeconds : 5;
  if (live && local)
    return (
      <LiveMailWorkspace
        view={tab}
        selectView={selectTab}
        onContactChange={(contact) => onContactChange?.(contact as WorkspaceRecord | null)}
        renderEmpty={workspace}
        showUnreadCount={showUnreadCount}
        remoteImages={remoteImages}
        blockTrackers={prefs?.mailBlockTrackersEnabled !== false}
        showTracking={prefs?.mailOpenTrackingEnabled === true}
        sendPreferences={{
          defaultSendAccount,
          defaultReplyMode,
          undoSendSeconds,
          autoArchiveOnSend: prefs?.mailAutoArchiveOnSend !== false,
        }}
        blockedSenders={
          Array.isArray(prefs?.mailBlockedSenders) ? prefs.mailBlockedSenders : []
        }
        onUpdateBlockedSenders={
          accountMailPreferences?.ready
            ? async (mailBlockedSenders) =>
                Boolean(
                  await accountMailPreferences.update({
                    mailBlockedSenders: mailBlockedSenders.map((entry) => ({
                      email: entry.email,
                      name: entry.name ?? undefined,
                    })),
                  }),
                )
            : undefined
        }
      />
    );
  return workspace(
    usesEmptyData(profile) || example
      ? undefined
      : '请在 Mac mini 本机打开邮件，局域网预览不读取真实邮件。',
  );
}
