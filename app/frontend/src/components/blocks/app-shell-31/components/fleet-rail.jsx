'use client';
import { Button } from '@/components/ui/button';
import { availableRailItems } from '@/config/navigation';
import { OperatorMenu } from './operator-menu';
import { ReuiGlyph } from './reui-mark';
import { GLASS_LEAN } from './shell-tokens';
import { SearchIcon, InfoIcon } from 'lucide-react';

// The rail floats over the page wash, so its groups are pills rather than a
// solid sidebar. customize: raise the tint where the wash is busier.
const PILL = 'flex flex-col items-center gap-1 rounded-full p-1.5';
// The same raised surface the groups take, so the mobile header reads as one
// of them laid on its side rather than a bar of its own.
export const RAIL_SURFACE =
  'relative rounded-full bg-(--shell-rail-surface) p-1.5 shadow-(--shell-rail-shadow) dark:bg-(--shell-rail-surface)';
// The brand well the rail puts the mark in, so the header's logo matches.
export const RAIL_WELL =
  'absolute inset-0 rounded-full bg-(--shell-rail-well) shadow-(--shell-rim)';
export const RAIL_SURFACE_RIM = `pointer-events-none absolute inset-0 rounded-full shadow-(--shell-rim) ${GLASS_LEAN}`;
// The brand well, the current item and hover all take the shell's lit rim.
const RIM = 'shadow-(--shell-rim)';
// Hover previews the same tint at a lower strength than the current item.
const RAISE =
  'workspace-rail-item hover:rounded-full hover:bg-transparent dark:hover:bg-transparent hover:text-(--shell-ink) hover:shadow-(--shell-rim) hover:[&_svg]:opacity-100';

function Pill({ tint, children }) {
  return (
    // An outer box-shadow paints beside the pill, never under it, so the fill
    // stays the design's tint over the wash rather than the tint over a shadow.
    <div className={`relative shrink-0 shadow-(--shell-rail-shadow) ${PILL} ${tint}`}>
      {/* The rim and the fill's lean both ride a layer of their own: the same
          classes on the pill box itself do not paint at this size. */}
      <span aria-hidden="true" className={RAIL_SURFACE_RIM} />
      {children}
    </div>
  );
}

export function FleetRail({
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
  return (
    <nav
      aria-label="工作台导航"
      className="flex h-full w-17 shrink-0 flex-col items-center justify-between gap-4 px-3 py-6 sm:w-23 sm:px-6"
    >
      <Pill tint="">
        <span className="relative flex size-8 items-center justify-center">
          <span aria-hidden="true" className={RAIL_WELL} />
          <ReuiGlyph className="relative size-8 shrink-0 text-(--shell-ink)" />
        </span>
        <Button
          variant="ghost"
          size="icon"
          aria-label="全局搜索"
          onClick={onSearch}
          className={`rounded-md text-(--shell-ink-icon) [&_svg]:opacity-80 ${RAISE}`}
        >
          <SearchIcon className="size-4.5" aria-hidden="true" />
        </Button>
      </Pill>

      <Pill tint="">
        {availableRailItems(vaultEnabled).map((item) => {
          const current = item.id === active;
          return (
            <Button
              key={item.id}
              variant="ghost"
              size="icon"
              aria-label={item.label}
              title={item.label}
              aria-current={current ? 'page' : undefined}
              onClick={() => onActiveChange(item.id)}
              className={
                current
                  ? `workspace-rail-item rounded-full hover:bg-transparent dark:hover:bg-transparent text-(--shell-ink) ${RIM}`
                  : `rounded-lg text-(--shell-ink-icon) [&_svg]:opacity-80 ${RAISE}`
              }
            >
              {item.icon}
            </Button>
          );
        })}
      </Pill>

      <Pill tint="bg-(--shell-rail-footer)">
        {renderFooterAction?.(`rounded-md text-(--shell-ink-icon) [&_svg]:opacity-80 ${RAISE}`)}
        <Button
          variant="ghost"
          size="icon"
          aria-label="演示设置"
          title="本地演示 · 未连接真实数据"
          onClick={onSettings}
          className={`rounded-md text-(--shell-ink-icon) [&_svg]:opacity-80 ${RAISE}`}
        >
          <InfoIcon className="size-4.5" aria-hidden="true" />
        </Button>
        <OperatorMenu
          triggerClassName={`rounded-md text-(--shell-ink-icon) [&_svg]:opacity-80 ${RAISE}`}
          onNavigate={onActiveChange}
          accountEmail={accountEmail}
          operatorProfile={operatorProfile}
          onSignOut={onSignOut}
        />
      </Pill>
    </nav>
  );
}
