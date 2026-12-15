import React from 'react';
import type { ComponentPropsWithoutRef, ComponentType } from 'react';
import './chat-avatar.css';
import { ActionTooltip } from '@/components/common/ActionTooltip';
import { Avatar, AvatarBadge, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { chatChannelIcons, type ChatChannel } from './ChatChannelIcons';
import { chatAvatarGradient, chatAvatarTone } from './chat-avatar';
import { cn } from '@/lib/utils';

export type ChatAvatarSize = 'sm' | 'default' | 'lg';
export type ChatPresence = keyof typeof chatPresenceLabel;

const TypedAvatar = Avatar as ComponentType<
  ComponentPropsWithoutRef<'span'> & { size?: ChatAvatarSize }
>;
const TypedAvatarImage = AvatarImage as ComponentType<ComponentPropsWithoutRef<'img'>>;
const TypedAvatarFallback = AvatarFallback as ComponentType<ComponentPropsWithoutRef<'span'>>;
const TypedAvatarBadge = AvatarBadge as ComponentType<
  ComponentPropsWithoutRef<'span'> & { 'data-presence'?: string }
>;

export const chatPresenceLabel = { online: '在线', offline: '离线' } as const;

export interface ChatAvatarProps {
  identity?: string | number | null;
  channel?: ChatChannel | string | null;
  size?: ChatAvatarSize;
  avatarSrc?: string | null;
  presence?: ChatPresence | string | null;
  initials?: string | null;
  className?: string;
}

export function ChatAvatar({
  identity,
  channel,
  size,
  avatarSrc,
  presence,
  initials,
  className,
}: ChatAvatarProps) {
  const [first, second, highlight] = chatAvatarTone(identity);
  const Channel =
    channel && Object.hasOwn(chatChannelIcons, channel)
      ? chatChannelIcons[channel as ChatChannel]
      : undefined;
  const presenceLabel =
    presence && Object.hasOwn(chatPresenceLabel, presence)
      ? chatPresenceLabel[presence as ChatPresence]
      : null;
  return (
    <TypedAvatar aria-hidden="true" className={cn('cx-avatar', className)} size={size}>
      {avatarSrc && <TypedAvatarImage src={avatarSrc} alt="" />}
      <TypedAvatarFallback
        className="cx-avatar-gradient"
        data-avatar-first={first}
        data-avatar-second={second}
        data-avatar-light={highlight}
        style={chatAvatarGradient(identity)}
      >
        {Array.from(String(initials ?? '').trim())[0]}
      </TypedAvatarFallback>
      {presenceLabel ? (
        <ActionTooltip
          label={presenceLabel}
          trigger={
            <TypedAvatarBadge
              data-presence={presence ?? undefined}
              className={presence === 'online' ? 'bg-success' : 'bg-(--color-text-muted)'}
            />
          }
        />
      ) : (
        Channel && (
          <TypedAvatarBadge className="cx-channel-badge">
            <Channel className="size-2.5 cx-channel-icon" />
          </TypedAvatarBadge>
        )
      )}
    </TypedAvatar>
  );
}
