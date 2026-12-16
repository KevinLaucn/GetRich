import type { LocalProfile, WorkspaceRecord } from '@/app/App';
import { chatChannelForTab } from '@/config/chat-channels';
import { ChatWorkspace } from '@/features/chat/ChatWorkspace';
import { usesExampleData, usesLiveData } from '@/config/data-source';
import type { SocialInboxState } from '@/features/chat/useSocialInbox';

export interface ChatPageProps {
  tab: string;
  onContactChange: (contact: WorkspaceRecord | null) => void;
  suppressUnreadHints: boolean;
  profile: LocalProfile;
  socialInbox: SocialInboxState;
  isSuperAdmin: boolean;
}

export function ChatPage({ tab, onContactChange, suppressUnreadHints, profile, socialInbox, isSuperAdmin }: ChatPageProps) {
  return (
    <ChatWorkspace
      channel={chatChannelForTab(tab ?? '')}
      example={usesExampleData(profile)}
      inbox={usesLiveData(profile) && isSuperAdmin ? socialInbox : undefined}
      onContactChange={onContactChange}
      showUnreadDot={!suppressUnreadHints}
    />
  );
}
