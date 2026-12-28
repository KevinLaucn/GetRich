import { useState } from 'react';
import { cn } from 'cn';
import { ChevronDown, Copy } from 'lucide-react';
import { chatChannelNames } from '@/config/chat-channels';
import { Badge } from '@/components/reui/badge';
import { Button } from '@/components/ui/button';
import {
  Collapsible,
  CollapsibleTrigger,
  AnimatedCollapsibleContent,
} from '@/components/ui/collapsible';
import { ActionTooltip } from './ActionTooltip';
import { ContactAvatar } from './ContactAvatar';
import { IntegrationBrand } from './IntegrationBrand';
import { notify } from './notifications';

interface ContactIdentityHeaderProps {
  name: string;
  email?: string;
  avatarUrl?: string;
  identities?: readonly {
    id: string;
    channel: string;
    externalValue: string;
    displayName?: string | null;
    identityScope?: string;
    linkSource?: string;
  }[];
  linked: boolean | null;
  compact?: boolean;
  identity?: string;
}

const channels: Record<string, string> = {
  ...chatChannelNames,
  email: '邮箱',
  web: '独立站',
  etsy: 'Etsy',
};

async function copyAddress(email: string) {
  try {
    await navigator.clipboard.writeText(email);
    notify.success({ title: '已复制邮箱地址' });
  } catch {
    notify.error({ title: '请选中邮箱地址手动复制' });
  }
}

export function ContactIdentityHeader({
  name,
  email,
  avatarUrl,
  identities = [],
  linked,
  compact,
  identity,
}: ContactIdentityHeaderProps) {
  const [expanded, setExpanded] = useState(false);
  const accounts = identities.filter(
    (item) =>
      item.linkSource !== 'derived' &&
      !(item.channel === 'email' && item.externalValue.toLowerCase() === email?.toLowerCase()),
  );
  const platforms = Array.from(new Set(accounts.map(({ channel }) => channel)));
  const Title = compact ? 'h1' : 'h2';
  return (
    <div
      className={cn('flex min-w-0 gap-3', compact ? 'items-start' : 'flex-col items-center pt-1')}
    >
      <ContactAvatar
        identity={identity ?? email ?? name}
        displayName={name}
        email={email}
        avatarSrc={avatarUrl}
        className="size-14 [&_[data-slot=avatar-fallback]]:text-xl"
      />
      <div
        className={cn(
          'flex min-w-0 flex-col gap-1',
          compact ? 'flex-1 items-start' : 'w-full items-center',
        )}
      >
        <div
          className={cn(
            'flex max-w-full flex-wrap items-center gap-x-2 gap-y-1',
            !compact && 'justify-center',
          )}
        >
          <Title
            className={cn(
              'min-w-0 text-lg font-semibold text-foreground wrap-anywhere',
              !compact && 'text-center',
            )}
          >
            {name}
          </Title>
          {linked != null && (
            <Badge variant={linked ? 'success-light' : 'secondary'} radius="full">
              {linked ? '已关联' : '未关联'}
            </Badge>
          )}
        </div>
        {email && (
          <div className="flex min-w-0 max-w-full items-center gap-1 text-(length:--font-size-ui) text-(--color-text-muted)">
            <span className="min-w-0 wrap-anywhere select-all">{email}</span>
            <ActionTooltip
              label="复制邮箱"
              trigger={
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label="复制邮箱"
                  onClick={() => void copyAddress(email)}
                >
                  <Copy aria-hidden="true" />
                </Button>
              }
            />
          </div>
        )}
        {accounts.length > 0 && (
          <Collapsible
            open={expanded}
            onOpenChange={setExpanded}
            className={cn('flex w-full min-w-0 flex-col', compact ? 'items-start' : 'items-center')}
          >
            <CollapsibleTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className={cn('h-auto max-w-full flex-wrap py-1', compact && 'px-0')}
                />
              }
              aria-label={'关联账号，' + platforms.map((c) => channels[c] ?? c).join('、')}
            >
              {platforms.map((channel) => (
                <IntegrationBrand
                  key={channel}
                  id={channel === 'email' ? 'gmail' : channel}
                  compact
                  className="size-4"
                />
              ))}
              <span className="ml-1 text-xs text-(--color-text-muted)">关联账号</span>
              <ChevronDown
                className={cn('size-3.5', expanded && 'rotate-180')}
                aria-hidden="true"
              />
            </CollapsibleTrigger>
            <AnimatedCollapsibleContent className="w-full min-w-0">
              <dl className="grid min-w-0 gap-2 pt-2 text-xs">
                {accounts.map((item) => (
                  <div key={item.id} className="flex min-w-0 justify-between gap-3">
                    <dt className="shrink-0 text-(--color-text-muted)">
                      {channels[item.channel] ?? item.channel}
                    </dt>
                    <dd className="min-w-0 text-right wrap-anywhere">
                      {item.identityScope && item.displayName
                        ? item.displayName
                        : item.externalValue}
                    </dd>
                  </div>
                ))}
              </dl>
            </AnimatedCollapsibleContent>
          </Collapsible>
        )}
      </div>
    </div>
  );
}
