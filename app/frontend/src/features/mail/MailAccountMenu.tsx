import { ChevronDown } from 'lucide-react';
import { WorkspaceMenuContent, WorkspaceMenuItem } from '@/components/common/WorkspaceMenu';
import {
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';
import { MailComposeIdentity } from './MailComposeIdentity';
import { ContactAvatar } from '@/components/common/ContactAvatar';

export interface MailAccountMenuOption {
  id: string;
  name?: string;
  email: string;
  initial?: string;
  avatarUrl?: string | null;
  avatarPending?: boolean;
}

export interface MailAccountMenuProps {
  accounts: MailAccountMenuOption[];
  selected?: MailAccountMenuOption | null;
  onChange: (value: string) => void;
  disabled?: boolean;
  sidebar?: boolean;
  note?: string;
}

export function MailAccountMenu({
  accounts,
  selected,
  onChange,
  disabled,
  sidebar = false,
  note,
}: MailAccountMenuProps) {
  const label = sidebar ? '邮箱账号' : '发件人';
  if (!selected) {
    return (
      <DropdownMenu>
        <DropdownMenuTrigger
          type="button"
          disabled
          className="mx-account-trigger"
          aria-label="邮箱账号：暂无账号"
        >
          <b aria-hidden="true">邮</b>
          <strong>暂无账号</strong>
          <ChevronDown className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
        </DropdownMenuTrigger>
      </DropdownMenu>
    );
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        type="button"
        className={cn(
          'focus-visible:outline-2 focus-visible:outline-ring',
          sidebar ? 'mx-account-trigger' : 'mx-compose-pill text-xs',
        )}
        aria-label={`${label}：${[selected.name, selected.email].filter(Boolean).join('，')}`}
        disabled={disabled}
      >
        {sidebar ? (
          <>
            <b aria-hidden="true">
              <ContactAvatar
                identity={selected.email}
                initials={selected.initial}
                avatarSrc={selected.avatarUrl ?? undefined}
                avatarPending={selected.avatarPending}
                className="size-full"
              />
            </b>
            <strong title={selected.email}>{selected.email}</strong>
          </>
        ) : (
          <MailComposeIdentity
            name={selected.name}
            email={selected.email}
            initial={selected.initial}
            avatarUrl={selected.avatarUrl}
            avatarPending={selected.avatarPending}
          />
        )}
        <ChevronDown className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
      </DropdownMenuTrigger>
      <WorkspaceMenuContent className="w-max max-w-(--available-width)" aria-label={`选择${label}`}>
        <DropdownMenuGroup>
          {note && <DropdownMenuLabel>{note}</DropdownMenuLabel>}
          <DropdownMenuRadioGroup value={selected.id} onValueChange={onChange}>
            {accounts.map(({ id, name, email, initial, avatarUrl, avatarPending }) => (
              <WorkspaceMenuItem key={id} kind="radio" value={id} rowId={id} closeOnClick>
                <MailComposeIdentity
                  name={name}
                  email={`<${email}>`}
                  initial={initial}
                  avatarUrl={avatarUrl}
                  avatarPending={avatarPending}
                />
              </WorkspaceMenuItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
      </WorkspaceMenuContent>
    </DropdownMenu>
  );
}
