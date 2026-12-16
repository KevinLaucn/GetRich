import React, { useState } from 'react';
import type { ComponentPropsWithoutRef, ComponentType } from 'react';
import { User } from 'lucide-react';
import './chat-avatar.css';
import { ActionTooltip } from '@/components/common/ActionTooltip';
import { Avatar, AvatarBadge, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { chatChannelIcons, type ChatChannel } from './ChatChannelIcons';
import { chatAvatarGradient, chatAvatarTone, resolveContactAvatar } from './chat-avatar';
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
  manualAvatarUrl?: string | null;
  providerAvatarUrl?: string | null;
  displayName?: string | null;
  email?: string | null;
  presence?: ChatPresence | string | null;
  initials?: string | null;
  className?: string;
}

export function ChatAvatar({
  identity,
  channel,
  size,
  avatarSrc,
  manualAvatarUrl,
  providerAvatarUrl,
  displayName,
  email,
  presence,
  initials,
  className,
}: ChatAvatarProps) {
  const [failedUrls, setFailedUrls] = useState<Record<string, true>>({});
  const stableIdentity = identity ?? email ?? displayName;
  const [first, second, highlight] = chatAvatarTone(stableIdentity);
  const resolved = resolveContactAvatar({
    manualAvatarUrl,
    providerAvatarUrl,
    avatarSrc,
    displayName,
    email,
    initials,
  });
  const activeUrl =
    resolved.avatarUrl && !failedUrls[resolved.avatarUrl] ? resolved.avatarUrl : undefined;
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
      {activeUrl && (
        <TypedAvatarImage
          src={activeUrl}
          alt=""
          referrerPolicy="no-referrer"
          onError={() =>
            setFailedUrls((prev) => (prev[activeUrl] ? prev : { ...prev, [activeUrl]: true }))
          }
        />
      )}
      <TypedAvatarFallback
        className="cx-avatar-gradient"
        data-avatar-first={first}
        data-avatar-second={second}
        data-avatar-light={highlight}
        style={chatAvatarGradient(stableIdentity)}
      >
        {resolved.initials || <User className="size-3.5 opacity-80" aria-hidden="true" />}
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

export const ContactAvatar = ChatAvatar;
