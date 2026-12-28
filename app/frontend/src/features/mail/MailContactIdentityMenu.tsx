import type { LucideIcon } from 'lucide-react';
import { ContactAvatar } from '@/components/common/ContactAvatar';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { WorkspaceMenuContent, WorkspaceMenuItem } from '@/components/common/WorkspaceMenu';

export interface MailContactIdentityAction {
  id: string;
  label: string;
  Icon?: LucideIcon;
  disabled?: boolean;
  onSelect: () => void;
}

export interface MailContactIdentityMenuProps {
  name: string;
  email?: string | null;
  initials?: string;
  avatarUrl?: string | null;
  label?: string;
  actions?: MailContactIdentityAction[];
  triggerClassName?: string;
}

export function MailContactIdentityMenu({
  name,
  email,
  initials,
  avatarUrl,
  label,
  actions = [],
  triggerClassName,
}: MailContactIdentityMenuProps) {
  const hasLabel = Boolean(label);
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger
        openOnHover
        render={
          <Button
            variant={hasLabel ? 'outline' : 'ghost'}
            size={hasLabel ? 'xs' : 'icon-xs'}
            className={triggerClassName}
            aria-label={`查看联系人：${name}`}
          />
        }
      >
        <ContactAvatar
          identity={email || name}
          initials={initials}
          avatarSrc={avatarUrl ?? undefined}
          size="sm"
          className={hasLabel ? 'data-[size=sm]:size-4!' : undefined}
        />
        {hasLabel && <span className="max-w-32 truncate">{label}</span>}
      </DropdownMenuTrigger>
      <WorkspaceMenuContent
        className="w-64 max-w-[calc(100vw-1.5rem)]"
        align="start"
        aria-label={`${name}的联系人卡片`}
      >
        <DropdownMenuGroup>
          <DropdownMenuLabel className="flex items-center gap-2 px-2 py-2">
            <ContactAvatar
              identity={email || name}
              initials={initials}
              avatarSrc={avatarUrl ?? undefined}
              size="lg"
            />
            <span className="min-w-0">
              <span className="block break-words text-sm font-medium text-(--color-text)">
                {name}
              </span>
              <span className="block break-all text-xs font-normal text-(--color-text-muted)">
                {email || '未记录邮箱'}
              </span>
            </span>
          </DropdownMenuLabel>
          {actions.length > 0 && <DropdownMenuSeparator />}
          {actions.map(({ id, label: actionLabel, Icon, disabled, onSelect }) => (
            <WorkspaceMenuItem
              key={id}
              rowId={id}
              label={actionLabel}
              icon={Icon}
              disabled={disabled}
              onClick={onSelect}
            />
          ))}
        </DropdownMenuGroup>
      </WorkspaceMenuContent>
    </DropdownMenu>
  );
}
