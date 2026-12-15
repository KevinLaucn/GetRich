import { Badge } from '@/components/reui/badge';
import { Skeleton } from '@/components/ui/skeleton';

import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from '@/components/ui/item';

function ProviderMedia({ variant = 'tile', children }) {
  if (variant === 'avatar') {
    return children;
  }

  return <span className="flex w-7 shrink-0 items-center justify-center">{children}</span>;
}

export function AccountRow({ account, actions, statusDetails, loading = false }) {
  return (
    <Item size="sm" className="gap-4 px-(--frame-panel-header-px) py-(--frame-panel-py)" role="listitem">
      {/* Media */}
      <ItemMedia
        variant="icon"
        className="group-has-data-[slot=item-description]/item:self-center group-has-data-[slot=item-description]/item:translate-y-0"
      >
        <ProviderMedia variant={account?.mediaVariant}>
          {loading ? (
            <Skeleton
              className="size-6 rounded-full motion-reduce:animate-none"
              aria-hidden="true"
            />
          ) : (
            account.media
          )}
        </ProviderMedia>
      </ItemMedia>

      {/* Content */}
      <ItemContent className="min-w-0">
        {loading ? (
          <>
            <ItemTitle className="min-h-5">
              <Skeleton
                className="h-3.5 w-36 max-w-full motion-reduce:animate-none"
                aria-hidden="true"
              />
            </ItemTitle>
            <div data-slot="item-description" className="flex min-h-4 items-center">
              <Skeleton
                className="h-2.5 w-24 max-w-full motion-reduce:animate-none"
                aria-hidden="true"
              />
            </div>
          </>
        ) : (
          <>
            <ItemTitle className="w-full min-w-0 flex-wrap gap-2">
              <span className="min-w-0 truncate">{account.label}</span>
              {account.badge ? (
                <Badge variant={account.badge.variant} size="sm">
                  {account.badge.label}
                </Badge>
              ) : null}
              {account.status ? (
                <Badge variant={account.status.variant} size="sm">
                  {account.status.label}
                </Badge>
              ) : null}
            </ItemTitle>
            {account.description ? (
              <ItemDescription className="truncate text-xs">{account.description}</ItemDescription>
            ) : null}
          </>
        )}
      </ItemContent>

      {statusDetails ? (
        <div
          data-slot="account-row-status"
          className="w-1/4 max-w-52 shrink-0 self-center empty:hidden max-md:order-last max-md:w-full max-md:max-w-full"
        >
          {statusDetails}
        </div>
      ) : null}

      {/* Actions */}
      {loading ? (
        <ItemActions className="shrink-0 self-center">
          <Skeleton className="size-7 rounded-full motion-reduce:animate-none" aria-hidden="true" />
        </ItemActions>
      ) : actions ? (
        <ItemActions className="shrink-0 self-center">{actions}</ItemActions>
      ) : null}
    </Item>
  );
}
