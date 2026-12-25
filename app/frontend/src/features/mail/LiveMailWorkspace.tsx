import { useSyncExternalStore } from 'react';
import { getMemoryCacheScope, subscribeCacheScope } from '@/lib/query-client';
import { canUseMailEndpoint } from '@/services/integrations/mail';
import { type LiveMailWorkspaceProps, MailState } from './live-mail-workspace-shared';
import { LocalInbox } from './LocalMailInbox';
import './mail-workspace.css';

export function LiveMailWorkspace({
  accountEmail,
  onContactChange,
  renderEmpty,
  view,
  selectView,
  showUnreadCount,
  remoteImages,
  blockTrackers,
  showTracking,
  sendPreferences,
  blockedSenders,
  onUpdateBlockedSenders,
}: LiveMailWorkspaceProps) {
  const memoryScope = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope);
  if (!canUseMailEndpoint()) {
    return (
      <MailState
        title="当前入口不支持真实邮件"
        description="请使用安全连接打开邮件。"
      />
    );
  }
  return (
    <LocalInbox
      key={JSON.stringify([memoryScope, accountEmail])}
      accountEmail={accountEmail}
      onContactChange={onContactChange}
      renderEmpty={renderEmpty}
      showUnreadCount={showUnreadCount}
      remoteImages={remoteImages}
      blockTrackers={blockTrackers}
      showTracking={showTracking}
      sendPreferences={sendPreferences}
      blockedSenders={blockedSenders}
      onUpdateBlockedSenders={onUpdateBlockedSenders}
      view={view}
      selectView={selectView}
    />
  );
}

export type { MailContactSelection, LiveMailSendPreferences, LiveMailWorkspaceProps } from './live-mail-workspace-shared';
