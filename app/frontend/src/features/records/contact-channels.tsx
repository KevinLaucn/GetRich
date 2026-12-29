import { Mail } from 'lucide-react';
import { IntegrationBrand } from '@/components/common/IntegrationBrand';
import { chatChannelNames } from '@/config/chat-channels';
import type { CrmIdentityInput } from '@/generated/api/types.gen';

export const channelNames: Record<string, string> = {
  ...chatChannelNames,
  email: '邮件',
  etsy: 'Etsy',
};

export function MethodIcon({ channel }: { channel: string }) {
  return channel === 'email' ? (
    <Mail className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
  ) : (
    <IntegrationBrand id={channel} compact className="size-4" />
  );
}

export function displayValue(item: CrmIdentityInput) {
  if (item.channel === 'email') return item.externalValue;
  // A manually entered alias describes the account, it isn't the value to copy.
  const label =
    item.identityScope || item.linkSource === 'chat'
      ? item.displayName?.trim() || item.externalValue
      : item.externalValue;
  return !item.identityScope &&
    item.channel === 'instagram' &&
    !label.startsWith('@') &&
    !/\s/.test(label)
    ? '@' + label
    : label;
}
