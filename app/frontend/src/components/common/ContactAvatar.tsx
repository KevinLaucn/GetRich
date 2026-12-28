import React, { useState } from 'react';
import type { ComponentPropsWithoutRef, ComponentType } from 'react';
import { User } from 'lucide-react';
import './contact-avatar.css';
import { ActionTooltip } from '@/components/common/ActionTooltip';
import { IntegrationBrand } from '@/components/common/IntegrationBrand';
import { Avatar, AvatarBadge, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { chatChannelIcons, type ChatChannel } from './ChatChannelIcons';
import { contactAvatarGradient, contactAvatarTone, resolveContactAvatar } from './contact-avatar';
import { cn } from '@/lib/utils';

export type ContactAvatarSize = 'sm' | 'default' | 'lg';
export type ChatPresence = keyof typeof chatPresenceLabel;

const TypedAvatar = Avatar as ComponentType<
  ComponentPropsWithoutRef<'span'> & { size?: ContactAvatarSize }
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

export interface ContactAvatarProps {
  identity?: string | number | null;
  channel?: ChatChannel | string | null;
  size?: ContactAvatarSize;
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

export function ContactAvatar(props: ContactAvatarProps) {
  // Reset image failures with the source, without retaining URLs across sessions.
  const { manualAvatarUrl, providerAvatarUrl, avatarSrc } = props;
  return <AvatarContent key={JSON.stringify([manualAvatarUrl, providerAvatarUrl, avatarSrc])} {...props} />;
}

function AvatarContent({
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
}: ContactAvatarProps) {
  const [loadedUrls, setLoadedUrls] = useState<Record<string, true>>({});
  const [failedUrls, setFailedUrls] = useState<Record<string, true>>({});
  const stableIdentity = identity ?? email ?? displayName;
  const [first, second, highlight] = contactAvatarTone(stableIdentity);
  const resolved = resolveContactAvatar({
    manualAvatarUrl,
    providerAvatarUrl,
    avatarSrc,
    displayName,
    email,
    initials,
  }, failedUrls);
  const activeUrl = resolved.avatarUrl;
  const isImageLoading =
    Boolean(activeUrl) && !loadedUrls[activeUrl!];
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
          key={activeUrl}
          src={activeUrl}
          alt=""
          referrerPolicy="no-referrer"
          onLoadingStatusChange={(status) => {
            if (status === 'loaded') {
              setLoadedUrls((prev) => (prev[activeUrl] ? prev : { ...prev, [activeUrl]: true }));
            } else if (status === 'error') {
              setFailedUrls((prev) => (prev[activeUrl] ? prev : { ...prev, [activeUrl]: true }));
            }
          }}
          onLoad={() => {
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
          style={contactAvatarGradient(stableIdentity)}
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
