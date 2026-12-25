import { useState } from 'react';

import { Button } from '@/components/ui/button';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetTitle,
  SheetTrigger,
} from '@/components/ui/sheet';
import { FleetRail, RAIL_SURFACE, RAIL_SURFACE_RIM, RAIL_WELL } from './fleet-rail';
import { ReuiGlyph } from './reui-mark';
import { SHELL_TOKENS } from './shell-tokens';
import { MenuIcon } from 'lucide-react';

/** Below lg the rail leaves the layout and returns as a drawer, so the panel
 *  takes the whole width and the sections stay one tap away. */
export function MobileRailSheet({
  active,
  vaultEnabled = false,
  onActiveChange,
  onSearch,
  onSettings,
  renderFooterAction,
  accountEmail,
  operatorProfile,
  onSignOut,
}) {
  const [open, setOpen] = useState(false);

  // Picking a section in the drawer has to close it.
  const selectInDrawer = (id) => {
    onActiveChange(id);
    setOpen(false);
  };

  return (
    <header className={`mb-2 flex items-center justify-between gap-2 lg:hidden ${RAIL_SURFACE}`}>
      <span aria-hidden="true" className={RAIL_SURFACE_RIM} />
      <span className="relative flex size-8 shrink-0 items-center justify-center">
        <span aria-hidden="true" className={RAIL_WELL} />
        <ReuiGlyph className="relative size-8 shrink-0 text-(--shell-ink)" />
      </span>

      <Sheet open={open} onOpenChange={setOpen}>
        <SheetTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="打开导航"
              className="rounded-full text-(--shell-ink-icon) hover:bg-(--shell-rail-hover) hover:text-(--shell-ink) dark:hover:bg-(--shell-rail-hover)"
            />
          }
        >
          <MenuIcon className="size-4.5" aria-hidden="true" />
        </SheetTrigger>
        {/* The rail brings its own glass, so the panel stays out of its way. It
            opens in a portal, outside the shell, so it carries the tokens. */}
        <SheetContent
          side="left"
          showCloseButton={false}
          className={`w-auto border-0 bg-transparent p-0 shadow-none ${SHELL_TOKENS}`}
        >
          <SheetTitle className="sr-only">工作台导航</SheetTitle>
          <SheetDescription className="sr-only">
            切换经营总览、询价、邮件和其他工作台页面。
          </SheetDescription>
          <FleetRail
            active={active}
            vaultEnabled={vaultEnabled}
            accountEmail={accountEmail}
            operatorProfile={operatorProfile}
            onSignOut={onSignOut}
            onActiveChange={selectInDrawer}
            renderFooterAction={renderFooterAction}
            onSearch={() => {
              setOpen(false);
              onSearch?.();
            }}
            onSettings={() => {
              setOpen(false);
              onSettings?.();
            }}
          />
        </SheetContent>
      </Sheet>
    </header>
  );
}
