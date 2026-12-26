import { useState } from "react"

import {
  SidebarInset,
  SidebarProvider,
  SidebarTrigger,
} from "@/components/ui/sidebar"
import { WorkspacePanel } from "@/components/blocks/app-shell-31/components/workspace-panel"
import { AppSidebar } from "./app-sidebar"

export function AppShell({
  active = "home",
  vaultEnabled = false,
  toolsEnabled = false,
  onActiveChange,
  children,
  assistant,
  onSearch,
  onSettings,
  onShortcuts,
  renderFooterAction,
  accountEmail,
  operatorProfile,
  onSignOut,
  toolbar,
}) {
  const [localRailItem, setLocalRailItem] = useState(active)
  const railItem = active ?? localRailItem
  const setRailItem = onActiveChange ?? setLocalRailItem

  return (
    <SidebarProvider
      defaultOpen={false}
      className="[--sidebar-width:260px] [--sidebar-border:transparent] h-svh min-h-0 overflow-clip"
    >
      {/* Sidebar */}
      <AppSidebar
        active={railItem}
        vaultEnabled={vaultEnabled}
          toolsEnabled={toolsEnabled}
        onActiveChange={setRailItem}
        onSearch={onSearch}
        onSettings={onSettings}
        onShortcuts={onShortcuts}
        renderFooterAction={renderFooterAction}
        accountEmail={accountEmail}
        operatorProfile={operatorProfile}
        onSignOut={onSignOut}
      />
      <SidebarInset className="ml-0! flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <header className="flex h-12 shrink-0 items-center px-3 md:hidden">
          <SidebarTrigger aria-label="打开导航" />
        </header>
        {toolbar}
        <div className="workspace-shell-panels flex min-h-0 min-w-0 flex-1 px-2 pb-2 md:p-4">
          <WorkspacePanel contentKey={railItem} assistant={assistant}>
            {children}
          </WorkspacePanel>
        </div>
      </SidebarInset>
    </SidebarProvider>
  )
}
