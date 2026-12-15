import type { LocalProfile, WorkspaceRecord } from '@/app/App';
import { chatChannelForTab } from '@/config/chat-channels';
import { ChatWorkspace } from '@/features/chat/ChatWorkspace';
import { usesExampleData } from '@/config/data-source';

export interface ChatPageProps {
  tab: string;
  onContactChange: (contact: WorkspaceRecord | null) => void;
  suppressUnreadHints: boolean;
  profile: LocalProfile;
}

export function ChatPage({ tab, onContactChange, suppressUnreadHints, profile }: ChatPageProps) {
  return (
    <ChatWorkspace
      channel={chatChannelForTab(tab)}
      example={usesExampleData(profile)}
      onContactChange={onContactChange}
      showUnreadDot={!suppressUnreadHints}
    />
  );
}
