import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { WorkspaceMenuContent, WorkspaceMenuItem } from '@/components/common/WorkspaceMenu';

export function ContactIdentityMenu({ name, email, initials, actions, triggerClassName }) {
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger
        openOnHover
        render={
          <Button
            variant="ghost"
            size="icon-xs"
            className={triggerClassName}
            aria-label={`查看联系人：${name}`}
          />
        }
      >
        <Avatar size="sm" aria-hidden="true">
          <AvatarFallback>{initials}</AvatarFallback>
        </Avatar>
      </DropdownMenuTrigger>
      <WorkspaceMenuContent
        className="w-64 max-w-[calc(100vw-1.5rem)]"
        align="start"
        aria-label={`${name}的联系人卡片`}
      >
        <DropdownMenuGroup>
          <DropdownMenuLabel className="flex items-center gap-2 px-2 py-2">
            <Avatar size="lg" aria-hidden="true">
              <AvatarFallback>{initials}</AvatarFallback>
            </Avatar>
            <span className="min-w-0">
              <span className="block break-words text-sm font-medium text-(--color-text)">
                {name}
              </span>
              <span className="block break-all text-xs font-normal text-(--color-text-muted)">
                {email || '未记录邮箱'}
              </span>
            </span>
          </DropdownMenuLabel>
          <DropdownMenuSeparator />
          {actions.map(({ id, label, Icon, disabled, onSelect }) => (
            <WorkspaceMenuItem
              key={id}
              rowId={id}
              label={label}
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
