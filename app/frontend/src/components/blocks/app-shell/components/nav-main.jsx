import { useState } from "react"
import { cn } from "@/lib/utils"

import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { SidebarGroup, SidebarGroupContent, SidebarGroupLabel, SidebarMenu, SidebarMenuButton, SidebarMenuItem, SidebarMenuSub, SidebarMenuSubButton, SidebarMenuSubItem, useSidebar } from "@/components/ui/sidebar"
import { availableRailItems } from "@/config/navigation"
import { NAV_MAIN } from "./data";
import { ChevronRightIcon } from "lucide-react"

// Match the existing mail sidebar's immediate hover/current paint. The
// collapsed route remains an accessible, centered icon button.
const routeRow = "workspace-rail-item workspace-rail-route rounded-(--radius-row) font-normal data-active:font-normal text-(--color-text) hover:text-(--color-text) [&>svg:first-child]:size-4.5! group-data-[collapsible=icon]:size-9! group-data-[collapsible=icon]:p-0! group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:gap-0"

function NavSubItem({
  child
}) {
  return (
    <SidebarMenuSubItem>
      {/* Sidebar */}
      <SidebarMenuSubButton render={<a href="#" />} isActive={child.isActive} aria-current={child.isActive ? "page" : undefined} className="workspace-rail-item rounded-(--radius-row) font-normal text-(--color-text) hover:text-(--color-text)">
        <span>{child.label}</span>
      </SidebarMenuSubButton>
    </SidebarMenuSubItem>
  )
}

function NavSubMenu({
  id,
  children
}) {
  return (
    <SidebarMenuSub id={`subnav-${id}`}>
      {children.map((child) => (
        <NavSubItem key={child.id} child={child} />
      ))}
    </SidebarMenuSub>
  )
}

// ── CollapsibleNavItem ──
// Isolated component so only this item re-renders on open/close toggle.

// Collapsed (icon) rail: the inline submenu would push the next item down, so
// the children open in a side dropdown anchored to the icon button instead.
function CollapsedNavItem({
  item
}) {
  return (
    <SidebarMenuItem>
      {/* Sidebar */}
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <SidebarMenuButton
              tooltip={item.label}
              isActive={item.isActive}
              aria-current={item.isActive ? "page" : undefined}
              className={routeRow}
              aria-label={item.label}
            />
          }
        >
          {item.icon}
          <span className="group-data-[collapsible=icon]:sr-only">{item.label}</span>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          side="right"
          align="start"
          sideOffset={8}
          className="min-w-48"
        >
          <DropdownMenuGroup>
            <DropdownMenuLabel>{item.label}</DropdownMenuLabel>
            {item.children.map((child) => (
              <DropdownMenuItem key={child.id} render={<a href="#" />}>
                {child.label}
              </DropdownMenuItem>
            ))}
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </SidebarMenuItem>
  )
}

// Expanded rail: the submenu expands inline under its parent button.
function ExpandedNavItem({
  item,
  open,
  onToggle
}) {
  return (
    <SidebarMenuItem>
      {/* Sidebar */}
      <SidebarMenuButton
        tooltip={item.label}
        isActive={item.isActive}
        aria-current={item.isActive ? "page" : undefined}
        className={routeRow}
        onClick={onToggle}
        aria-expanded={open}
        aria-controls={`subnav-${item.id}`}
      >
        {item.icon}
        <span className="truncate">{item.label}</span>
        <ChevronRightIcon className={cn(
                          "ml-auto size-4 shrink-0 opacity-60 transition-transform duration-200",
                          open && "rotate-90"
                        )} aria-hidden="true" />
      </SidebarMenuButton>

      {open && <NavSubMenu id={item.id} children={item.children} />}
    </SidebarMenuItem>
  )
}

function CollapsibleNavItem({
  item
}) {
  const { state } = useSidebar()
  // Kept on the always-mounted parent so the expanded open state survives a
  // collapse/expand cycle instead of resetting when the branch swaps.
  const [open, setOpen] = useState(() => item.children.some((c) => c.isActive))

  return state === "collapsed" ? (
    <CollapsedNavItem item={item} />
  ) : (
    <ExpandedNavItem
      item={item}
      open={open}
      onToggle={() => setOpen((prev) => !prev)}
    />
  )
}

function LeafNavItem({
  item,
  isActive,
  onSelect,
}) {
  return (
    <SidebarMenuItem>
      {/* Sidebar */}
      <SidebarMenuButton
        tooltip={item.label}
        isActive={isActive ?? item.isActive}
        aria-current={(isActive ?? item.isActive) ? "page" : undefined}
        aria-label={item.label}
        className={routeRow}
        onClick={onSelect ? () => onSelect(item.id) : undefined}
        render={onSelect ? undefined : <a href="#" />}
      >
        {item.icon}
        <span className="group-data-[collapsible=icon]:sr-only">{item.label}</span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  )
}

export function NavMain({
  active,
  vaultEnabled = false,
  toolsEnabled = false,
  onActiveChange,
}) {
  const items = onActiveChange ? availableRailItems(vaultEnabled, toolsEnabled) : NAV_MAIN

  return (
    <SidebarGroup className="group-data-[collapsible=icon]:px-1.5">
      {/* Sidebar */}
      <SidebarGroupLabel className="in-data-[state=collapsed]:hidden">
        工作台
      </SidebarGroupLabel>
      <SidebarGroupContent>
        <SidebarMenu className="gap-0.5">
          {items.map((item) =>
            item.children ? (
              <CollapsibleNavItem
                key={item.id}
                item={item}
              />
            ) : (
              <LeafNavItem
                key={item.id}
                item={item}
                isActive={onActiveChange ? item.id === active : item.isActive}
                onSelect={onActiveChange}
              />
            )
          )}
        </SidebarMenu>
      </SidebarGroupContent>
    </SidebarGroup>
  );
}