import React, { useState } from 'react';
import type { ComponentPropsWithoutRef, ComponentType } from 'react';
import { User } from 'lucide-react';
import './chat-avatar.css';
import { ActionTooltip } from '@/components/common/ActionTooltip';
import { IntegrationBrand } from '@/components/common/IntegrationBrand';
import { Avatar, AvatarBadge, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { chatChannelIcons, type ChatChannel } from './ChatChannelIcons';
import { chatAvatarGradient, chatAvatarTone, resolveContactAvatar } from './chat-avatar';
import { cn } from '@/lib/utils';

export type ChatAvatarSize = 'sm' | 'default' | 'lg';
export type ChatPresence = keyof typeof chatPresenceLabel;

const loadedAvatarUrls = new Set<string>();

const TypedAvatar = Avatar as ComponentType<
  ComponentPropsWithoutRef<'span'> & { size?: ChatAvatarSize }
>;
const TypedAvatarImage = AvatarImage as ComponentType<
  ComponentPropsWithoutRef<'img'> & {
    onLoadingStatusChange?: (status: 'idle' | 'loading' | 'loaded' | 'error') => void;
  }
>;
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
  avatarPending?: boolean;
  coloredChannel?: boolean;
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
  avatarPending = false,
  coloredChannel = false,
  className,
}: ChatAvatarProps) {
  const [loadedUrls, setLoadedUrls] = useState<Record<string, true>>({});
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
  const isImageLoading =
    Boolean(activeUrl) && !loadedAvatarUrls.has(activeUrl!) && !loadedUrls[activeUrl!];
  const isPending = Boolean((avatarPending && !activeUrl) || isImageLoading);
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
          onLoadingStatusChange={(status) => {
            if (status === 'loaded') {
              loadedAvatarUrls.add(activeUrl);
              setLoadedUrls((prev) => (prev[activeUrl] ? prev : { ...prev, [activeUrl]: true }));
            } else if (status === 'error') {
              setFailedUrls((prev) => (prev[activeUrl] ? prev : { ...prev, [activeUrl]: true }));
            }
          }}
          onLoad={() => {
            loadedAvatarUrls.add(activeUrl);
            setLoadedUrls((prev) => (prev[activeUrl] ? prev : { ...prev, [activeUrl]: true }));
          }}
          onError={() =>
            setFailedUrls((prev) => (prev[activeUrl] ? prev : { ...prev, [activeUrl]: true }))
          }
        />
      )}
      {isPending ? (
        <TypedAvatarFallback className="bg-(--color-fill-soft)" />
      ) : (
        <TypedAvatarFallback
          className="cx-avatar-gradient"
          data-avatar-first={first}
          data-avatar-second={second}
          data-avatar-light={highlight}
          style={chatAvatarGradient(stableIdentity)}
        >
          {resolved.initials || <User className="size-3.5 opacity-80" aria-hidden="true" />}
        </TypedAvatarFallback>
      )}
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
          <TypedAvatarBadge className="cx-channel-badge" data-brand-channel={coloredChannel && channel !== 'web' ? channel : undefined}>
            {coloredChannel && channel && channel !== 'web' ? (
              <IntegrationBrand id={channel} compact className="cx-channel-icon" />
            ) : (
              <Channel className="size-2.5 cx-channel-icon" />
            )}
          </TypedAvatarBadge>
        )
      )}
    </TypedAvatar>
  );
}

export const ContactAvatar = ChatAvatar;
