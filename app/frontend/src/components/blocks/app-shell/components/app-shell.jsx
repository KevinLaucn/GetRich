import { useState, useSyncExternalStore } from "react"
import { createPortal } from "react-dom"
import { ChevronLeft, ChevronRight } from "lucide-react"

import { ActionTooltip } from "@/components/common/ActionTooltip"
import { Button } from "@/components/ui/button"
import {
  SidebarInset,
  SidebarProvider,
  SidebarTrigger,
  useSidebar,
} from "@/components/ui/sidebar"
import { canGoBack, canGoForward, subscribeToPath } from "@/lib/browser-navigation"
import { WorkspacePanel } from "@/components/blocks/app-shell/components/workspace-panel"
import { AppSidebar } from "./app-sidebar"

function TitleBarNavigation() {
  const { open, openMobile, isMobile } = useSidebar()
  const expanded = isMobile ? openMobile : open
  const toggleLabel = expanded ? "收起主导航" : "展开主导航"
  const back = useSyncExternalStore(subscribeToPath, canGoBack)
  const forward = useSyncExternalStore(subscribeToPath, canGoForward)

  return (
    <>
      <ActionTooltip
        side="bottom"
        label={toggleLabel}
        trigger={<SidebarTrigger className="workspace-rail-item" aria-label={toggleLabel} aria-expanded={expanded} />}
      />
      <ActionTooltip
        side="bottom"
        label="后退"
        disabled={!back}
        trigger={
          <Button className="workspace-rail-item" variant="ghost" size="icon-sm" aria-label="后退" disabled={!back} onClick={() => window.history.back()}>
            <ChevronLeft aria-hidden="true" />
          </Button>
        }
      />
      <ActionTooltip
        side="bottom"
        label="前进"
        disabled={!forward}
        trigger={
          <Button className="workspace-rail-item" variant="ghost" size="icon-sm" aria-label="前进" disabled={!forward} onClick={() => window.history.forward()}>
            <ChevronRight aria-hidden="true" />
          </Button>
        }
      />
    </>
  )
}

export function AppShell({
  active = "home",
  navigationHost,
  vaultEnabled = false,
  toolsEnabled = false,
  webdavEnabled = false,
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
      className="[--sidebar-width:260px] [--sidebar-border:transparent] h-svh min-h-0 overflow-clip has-data-[variant=inset]:bg-transparent **:data-[slot=sidebar-inner]:bg-transparent"
    >
      {/* Keep the title bar trigger under the same provider as the rail and its shortcut. */}
      {navigationHost && createPortal(<TitleBarNavigation />, navigationHost)}
      {/* Sidebar */}
      <AppSidebar
        showTrigger={!navigationHost}
        active={railItem}
        vaultEnabled={vaultEnabled}
          toolsEnabled={toolsEnabled}
          webdavEnabled={webdavEnabled}
        onActiveChange={setRailItem}
        onSearch={onSearch}
        onSettings={onSettings}
        onShortcuts={onShortcuts}
        renderFooterAction={renderFooterAction}
        accountEmail={accountEmail}
        operatorProfile={operatorProfile}
        onSignOut={onSignOut}
      />
      <SidebarInset className="ml-0! flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden md:peer-data-[variant=inset]:m-(--space-workspace-edge)">
        {!navigationHost && (
          <header className="flex h-12 shrink-0 items-center px-3 md:hidden">
            <SidebarTrigger aria-label="打开导航" />
          </header>
        )}
        {toolbar}
        <div className="workspace-shell-panels flex min-h-0 min-w-0 flex-1">
          <WorkspacePanel contentKey={railItem} assistant={assistant}>
            {children}
          </WorkspacePanel>
        </div>
      </SidebarInset>
    </SidebarProvider>
  )
}
