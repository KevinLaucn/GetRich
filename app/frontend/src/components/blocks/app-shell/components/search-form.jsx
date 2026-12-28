import { useEffect, useId, useState } from "react";

import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Kbd } from "@/components/ui/kbd"
import { SidebarGroup, SidebarGroupContent, useSidebar } from "@/components/ui/sidebar"
import { ActionTooltip } from "@/components/common/ActionTooltip"
import { ariaShortcut, shortcutHint, workspaceBindings } from "@/lib/shortcuts/bindings"
import { SearchIcon } from "lucide-react"

export function SearchForm({
  onSearch,
  ...props
}) {
  const [open, setOpen] = useState(false)
  const searchInputId = useId()
  const { state, isMobile } = useSidebar()
  const compact = state === "collapsed" && !isMobile

  useEffect(() => {
    if (onSearch) return undefined
    function onKeyDown(event) {
      if (event.key.toLowerCase() === "k" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault()
        setOpen(true)
      }
    }

    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [onSearch])

  const triggerSearch = () => {
    if (onSearch) {
      onSearch()
      return
    }
    setOpen(true)
  }

  const searchButton = (
    <Button
      id="search"
      type="button"
      variant={compact ? "ghost" : "outline"}
      size={compact ? "icon" : "default"}
      aria-label="全局搜索"
      aria-keyshortcuts={ariaShortcut(workspaceBindings.search)}
      className={compact ? "workspace-rail-item size-(--size-rail-button)" : "w-full justify-start font-normal"}
      onClick={triggerSearch}
    >
      <SearchIcon aria-hidden="true" className={compact ? "size-(--size-rail-icon)" : "size-3.5 opacity-60"} />
      {!compact && (
        <>
          <span>搜索...</span>
          <Kbd className="ml-auto">{shortcutHint(workspaceBindings.search, '+')}</Kbd>
        </>
      )}
    </Button>
  )

  return (
    <form {...props}>
      {/* Sidebar */}
      <SidebarGroup className="py-0">
        <SidebarGroupContent className="relative group-data-[collapsible=icon]:flex group-data-[collapsible=icon]:w-8 group-data-[collapsible=icon]:justify-center">
          {compact ? (
            <ActionTooltip
              side="right"
              label="全局搜索"
              shortcut={shortcutHint(workspaceBindings.search, '+')}
              trigger={searchButton}
            />
          ) : searchButton}
        </SidebarGroupContent>
      </SidebarGroup>

      {!onSearch && (
        <Dialog open={open} onOpenChange={setOpen}>
          <DialogHeader className="sr-only">
            <DialogTitle>搜索</DialogTitle>
            <DialogDescription>搜索工作台内容。</DialogDescription>
          </DialogHeader>
          <DialogContent className="max-w-md px-4 py-2 **:data-[slot=dialog-close]:top-1/2 **:data-[slot=dialog-close]:right-3 **:data-[slot=dialog-close]:-translate-y-1/2 **:data-[slot=dialog-close]:opacity-60">
            <div className="relative flex items-center gap-3">
              <SearchIcon aria-hidden="true" className="pointer-events-none size-4 opacity-60 select-none" />
              <Input
                id={searchInputId}
                className="h-10 border-none p-0 shadow-none outline-none focus-visible:ring-0"
                autoFocus
                placeholder="输入关键词搜索..."
                aria-label="搜索"
              />
            </div>
          </DialogContent>
        </Dialog>
      )}
    </form>
  )
}
