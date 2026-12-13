import { chatChannelForTab } from '@/config/chat-channels';
import { ChatWorkspace } from '@/features/chat/ChatWorkspace';
import { usesExampleData } from '@/config/data-source';
export function ChatPage({ tab, onContactChange, suppressUnreadHints, profile }) {
  return (
    <ChatWorkspace
      channel={chatChannelForTab(tab)}
      example={usesExampleData(profile)}
      onContactChange={onContactChange}
      showUnreadDot={!suppressUnreadHints && profile?.chatUnreadHintsEnabled !== false}
    />
  );
}
