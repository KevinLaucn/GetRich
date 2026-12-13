'use client';

import { useTheme } from 'next-themes';

import { useIsMobile } from '@/hooks/use-mobile';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { WorkspaceMenuContent } from '@/components/common/WorkspaceMenu';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { OPERATOR, THEME_OPTIONS } from './data';
import {
  SHELL_MENU,
  SHELL_MENU_GROUP,
  SHELL_MENU_ITEM,
  SHELL_MENU_ITEM_STATIC,
  SHELL_MENU_LABEL,
  SHELL_MENU_MUTED,
  SHELL_MENU_SEPARATOR,
  SHELL_TOGGLE,
  SHELL_TOGGLE_ITEM,
} from './shell-menu';
import { SettingsIcon, PaletteIcon, LogOutIcon } from 'lucide-react';

// The swatches are one control, so the group owns the track and the selection.
function ThemeSwatches() {
  const { theme, setTheme } = useTheme();
  // The menu mounts on open, long after the theme resolves: no hydration gate.
  const current = theme ?? 'system';

  return (
    <ToggleGroup
      multiple={false}
      value={[current]}
      // A theme is always set, so pressing the active one again changes nothing.
      onValueChange={(value) => value[0] && setTheme(value[0])}
      spacing={0.5}
      size="sm"
      aria-label="界面主题"
      className={SHELL_TOGGLE}
    >
      {THEME_OPTIONS.map(({ value, label, icon }) => (
        <ToggleGroupItem key={value} value={value} aria-label={label} className={SHELL_TOGGLE_ITEM}>
          {icon}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}

export function OperatorMenu({ onNavigate, accountEmail, operatorProfile, onSignOut }) {
  const isMobile = useIsMobile();
  const name = operatorProfile?.fullName || OPERATOR.name;
  const initials = operatorProfile?.fullName
    ? Array.from(name).slice(0, 2).join('').toLocaleUpperCase()
    : OPERATOR.initials;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="账户菜单"
            // The portrait fills the target, so the ghost surface stays out of
            // the way and only the focus ring marks the control.
            className="rounded-full p-0 hover:bg-transparent"
          />
        }
      >
        <Avatar className="size-8">
          {operatorProfile?.avatar && <AvatarImage src={operatorProfile.avatar} alt="" />}
          <AvatarFallback className="text-(length:--font-size-avatar)">{initials}</AvatarFallback>
        </Avatar>
      </DropdownMenuTrigger>

      {/* Beside the rail on desktop, where the left edge leaves no room below.
          On mobile the rail is thin and the menu drops the default way. */}
      <WorkspaceMenuContent
        glide={false}
        aria-label="账户菜单"
        side={isMobile ? 'bottom' : 'right'}
        align={isMobile ? 'start' : 'end'}
        sideOffset={isMobile ? 4 : 12}
        className={`w-64 ${SHELL_MENU}`}
      >
        <DropdownMenuGroup>
          <DropdownMenuLabel className={`flex items-center gap-2.5 py-2 ${SHELL_MENU_LABEL}`}>
            <Avatar className="size-8">
              {operatorProfile?.avatar && <AvatarImage src={operatorProfile.avatar} alt="" />}
              <AvatarFallback className="text-xs font-semibold">{initials}</AvatarFallback>
            </Avatar>
            <span className="flex min-w-0 flex-col">
              <span className="truncate text-sm font-semibold">{name}</span>
              <span className={`truncate text-xs font-normal ${SHELL_MENU_MUTED}`}>
                {accountEmail ?? OPERATOR.email}
              </span>
            </span>
          </DropdownMenuLabel>

          <DropdownMenuSeparator className={SHELL_MENU_SEPARATOR} />

          <DropdownMenuGroup className={SHELL_MENU_GROUP}>
            <DropdownMenuItem className={SHELL_MENU_ITEM} onClick={() => onNavigate?.('settings')}>
              <SettingsIcon aria-hidden="true" />
              设置
            </DropdownMenuItem>
          </DropdownMenuGroup>

          <DropdownMenuSeparator className={SHELL_MENU_SEPARATOR} />

          {/* The swatches set a value in place, so the menu outlives the click. */}
          <DropdownMenuItem closeOnClick={false} className={SHELL_MENU_ITEM_STATIC}>
            <PaletteIcon aria-hidden="true" />
            主题
            <span className="ml-auto">
              <ThemeSwatches />
            </span>
          </DropdownMenuItem>
          {onSignOut && (
            <>
              <DropdownMenuSeparator className={SHELL_MENU_SEPARATOR} />
              <DropdownMenuItem className={SHELL_MENU_ITEM} onClick={onSignOut}>
                <LogOutIcon aria-hidden="true" />
                退出登录
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuGroup>
      </WorkspaceMenuContent>
    </DropdownMenu>
  );
}
