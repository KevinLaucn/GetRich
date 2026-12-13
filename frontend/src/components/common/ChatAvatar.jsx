import React from 'react';
import './chat-avatar.css';
import { ActionTooltip } from '@/components/common/ActionTooltip';
import { Avatar, AvatarBadge, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { chatChannelIcons } from './ChatChannelIcons';
import { chatAvatarTone } from './chat-avatar';

export const chatPresenceLabel = { online: '在线', offline: '离线' };

export function ChatAvatar({ identity, channel, size, avatarSrc, presence }) {
  const [first, second, highlight] = chatAvatarTone(identity);
  const Channel = chatChannelIcons[channel];
  const presenceLabel = Object.hasOwn(chatPresenceLabel, presence) ? chatPresenceLabel[presence] : null;
  return (
    <Avatar aria-hidden="true" className="cx-avatar" size={size}>
      {avatarSrc && <AvatarImage src={avatarSrc} alt="" />}
      <AvatarFallback
        className="cx-avatar-gradient"
        data-avatar-first={first}
        data-avatar-second={second}
        data-avatar-light={highlight}
      />
      {presenceLabel ? (
        <ActionTooltip label={presenceLabel} trigger={
          <AvatarBadge
            data-presence={presence}
            className={presence === 'online' ? 'bg-success' : 'bg-(--color-text-muted)'}
          />
        } />
      ) : Channel && (
        <AvatarBadge className="cx-channel-badge"><Channel className="size-2.5 cx-channel-icon" /></AvatarBadge>
      )}
    </Avatar>
  );
}
