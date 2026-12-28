import { Sidebar, SidebarContent, SidebarFooter, SidebarHeader, SidebarTrigger } from "@/components/ui/sidebar"

import { Logo } from "./logo"
import { NavMain } from "./nav-main"
import { NavWorkspace } from "./nav-workspace"
// 通知中心暂未接入真实数据，保留组件，暂时不显示。
// import { NotificationsPopover } from "./notifications-popover"
import { SearchForm } from "./search-form"

export function AppSidebar({
  active,
  showTrigger = true,
  vaultEnabled = false,
  toolsEnabled = false,
  webdavEnabled = false,
  onActiveChange,
  onSearch,
  onSettings,
  onShortcuts,
  renderFooterAction,
  accountEmail,
  operatorProfile,
  onSignOut,
}) {
  return (
    <Sidebar collapsible="icon" variant="inset">
      {/* Header */}
      <SidebarHeader className="flex flex-row items-center justify-between in-data-[state=collapsed]:flex-col in-data-[state=collapsed]:items-start in-data-[state=collapsed]:justify-center">
        <div className="inline-flex min-h-10 items-center gap-2 px-0.5 transition-all duration-200 ease-linear">
          <Logo />
          <span className="text-sm font-medium in-data-[state=collapsed]:hidden">
            搞钱办
          </span>
        </div>

        {showTrigger && (
          <div className="inline-flex items-center gap-0.5 in-data-[state=collapsed]:w-8 in-data-[state=collapsed]:flex-col">
            {/* 通知中心暂时隐藏，接入真实通知后恢复。<NotificationsPopover /> */}
            <SidebarTrigger className="workspace-rail-item group-data-[collapsible=icon]:size-(--size-rail-button) [&_svg]:size-(--size-rail-icon)! [&_svg]:transition-transform [&_svg]:duration-200 in-data-[state=collapsed]:[&_svg]:rotate-180" />
          </div>
        )}
      </SidebarHeader>

      {/* Sidebar */}
      <SidebarContent>
        <div className="py-2 pt-2">
          <SearchForm onSearch={onSearch} />
        </div>

        <NavMain
          active={active}
          vaultEnabled={vaultEnabled}
          toolsEnabled={toolsEnabled}
          webdavEnabled={webdavEnabled}
          onActiveChange={onActiveChange}
        />
      </SidebarContent>

      {/* Footer */}
      <SidebarFooter>
        {renderFooterAction && (
          <div className="flex items-center gap-1 px-1 in-data-[state=collapsed]:flex-col in-data-[state=collapsed]:px-0">
            {renderFooterAction("workspace-rail-item size-8")}
          </div>
        )}
        <NavWorkspace
          accountEmail={accountEmail}
          operatorProfile={operatorProfile}
          onSignOut={onSignOut}
          onSettings={onSettings}
          onShortcuts={onShortcuts}
          onNavigate={onActiveChange}
        />
      </SidebarFooter>
    </Sidebar>
  )
}
