import { SidebarGroup, SidebarGroupContent, SidebarGroupLabel, SidebarMenu, SidebarMenuButton, SidebarMenuItem, useSidebar } from "@/components/ui/sidebar"
import { availableRailItems } from "@/config/navigation"

// Match the existing mail sidebar's immediate hover/current paint. The
// collapsed route remains an accessible, centered icon button.
const routeRow = "workspace-rail-item workspace-rail-route rounded-(--radius-row) font-normal data-active:font-normal text-(--color-text) hover:text-(--color-text) [&>svg:first-child]:size-4.5! group-data-[collapsible=icon]:size-9! group-data-[collapsible=icon]:p-0! group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:gap-0"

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
        isActive={isActive}
        aria-current={isActive ? "page" : undefined}
        aria-label={item.label}
        className={routeRow}
        onClick={() => onSelect(item.id)}
      >
        {item.icon}
        <span className="group-data-[collapsible=icon]:sr-only">{item.label}</span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  )
}

export function NavMain({ active, vaultEnabled = false, toolsEnabled = false, webdavEnabled = false, onActiveChange }) {
  const { isMobile, setOpenMobile } = useSidebar()
  function selectRoute(id) {
    if (isMobile) setOpenMobile(false)
    onActiveChange(id)
  }
  const items = availableRailItems(vaultEnabled, toolsEnabled, webdavEnabled)
  return (
    <SidebarGroup className="group-data-[collapsible=icon]:px-1.5">
      <SidebarGroupLabel className="in-data-[state=collapsed]:hidden">工作台</SidebarGroupLabel>
      <SidebarGroupContent>
        <SidebarMenu className="gap-0.5">
          {items.map(item => <LeafNavItem key={item.id} item={item} isActive={item.id === active} onSelect={selectRoute} />)}
        </SidebarMenu>
      </SidebarGroupContent>
    </SidebarGroup>
  )
}
