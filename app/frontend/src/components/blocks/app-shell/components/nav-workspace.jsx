import { useEffect, useState } from "react"
import { cn } from "@/lib/utils"
import { useTheme } from "next-themes"

import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar"
import { buttonVariants } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuShortcut, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem, useSidebar } from "@/components/ui/sidebar"
import { ariaShortcut, shortcutHint, workspaceBindings } from "@/lib/shortcuts/bindings"
import { SunIcon, MoonIcon, MonitorIcon, PaletteIcon, MoreHorizontalIcon, SettingsIcon, LogOutIcon, Keyboard } from "lucide-react"

// ── Constants ──

const THEMES = [
  {
    value: "light",
    label: "浅色",
    icon: (
      <SunIcon className="size-3.5" aria-hidden="true" />
    ),
  },
  {
    value: "dark",
    label: "深色",
    icon: (
      <MoonIcon className="size-3.5" aria-hidden="true" />
    ),
  },
  {
    value: "system",
    label: "跟随设备",
    icon: (
      <MonitorIcon className="size-3.5" aria-hidden="true" />
    ),
  },
]

// ── Theme Toggle ──

function ThemeMenuItem() {
  const { theme, setTheme } = useTheme()
  const [mounted, setMounted] = useState(false)

  useEffect(() => {
    setMounted(true)
  }, [])

  const currentTheme = mounted ? (theme ?? "system") : "system"
  const currentIndex = Math.max(
    0,
    THEMES.findIndex((t) => t.value === currentTheme)
  )
  const nextTheme = THEMES[(currentIndex + 1) % THEMES.length]

  return (
    <DropdownMenuItem
      closeOnClick={false}
      label="主题"
      onClick={() => setTheme(nextTheme.value)}
    >
      <PaletteIcon aria-hidden="true" />
      主题
      <span className="sr-only">
        当前：{THEMES[currentIndex].label}；点击切换至{nextTheme.label}
      </span>
      <div
        className="bg-muted/60 ml-auto inline-flex items-center gap-0.5 rounded-full p-0.5"
        aria-hidden="true"
      >
        {THEMES.map(({ value, icon }) => (
          <span
            key={value}
            className={cn(
              buttonVariants({ variant: "ghost", size: "icon-xs" }),
              "rounded-full",
              currentTheme === value
                ? "bg-background text-foreground shadow-sm"
                : "text-muted-foreground"
            )}
          >
            {icon}
          </span>
        ))}
      </div>
    </DropdownMenuItem>
  )
}

// ── Nav Workspace ──

export function NavWorkspace({
  accountEmail,
  operatorProfile,
  onSignOut,
  onSettings,
  onShortcuts,
  onNavigate,
}) {
  const { isMobile, setOpenMobile } = useSidebar()
  const displayName = operatorProfile?.fullName?.trim() || accountEmail || "当前账号"
  const initials = displayName.charAt(0).toUpperCase()

  return (
    <SidebarMenu>
      {/* Sidebar */}
      <SidebarMenuItem>
        <DropdownMenu>
          <DropdownMenuTrigger
            className="-ml-1 bg-transparent pr-0! group-data-[collapsible=icon]:ml-0! group-data-[collapsible=icon]:justify-center"
            render={<SidebarMenuButton className="workspace-rail-item rounded-(--radius-row)" aria-label="账户菜单" />}
          >
            <Avatar className="size-6 shrink-0">
              {operatorProfile?.avatar && <AvatarImage src={operatorProfile.avatar} alt="" />}
              <AvatarFallback>{initials}</AvatarFallback>
            </Avatar>
            <span className="truncate text-sm font-medium in-data-[state=collapsed]:hidden">
              {displayName}
            </span>
            <MoreHorizontalIcon className="mr-1 ml-auto size-4 shrink-0 opacity-50 in-data-[state=collapsed]:hidden" aria-hidden="true" />
          </DropdownMenuTrigger>

          <DropdownMenuContent
            side={isMobile ? "top" : "right"}
            align="end"
            sideOffset={8}
            className="w-60"
            aria-label="账户菜单"
          >
            <DropdownMenuGroup>
              <DropdownMenuLabel className="text-muted-foreground text-xs font-normal">
                {accountEmail ? `当前账号：${accountEmail}` : "工作区"}
              </DropdownMenuLabel>

            </DropdownMenuGroup>

            <DropdownMenuSeparator />

            <DropdownMenuGroup>
              <DropdownMenuLabel className="text-muted-foreground text-xs font-normal">
                账户与偏好
              </DropdownMenuLabel>

              <DropdownMenuItem onClick={() => { if (isMobile) setOpenMobile(false); onNavigate ? onNavigate("settings") : onSettings?.(); }}>
                <SettingsIcon aria-hidden="true" />
                偏好设置
              </DropdownMenuItem>
              <ThemeMenuItem />
              {onShortcuts && (
                <DropdownMenuItem aria-keyshortcuts={ariaShortcut(workspaceBindings.help)} onClick={() => { if (isMobile) setOpenMobile(false); onShortcuts(); }}>
                  <Keyboard aria-hidden="true" />
                  键盘快捷键
                  <DropdownMenuShortcut>{shortcutHint(workspaceBindings.help)}</DropdownMenuShortcut>
                </DropdownMenuItem>
              )}
            </DropdownMenuGroup>

            {onSignOut && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuGroup>
                  <DropdownMenuItem onClick={() => { if (isMobile) setOpenMobile(false); onSignOut(); }}>
                    <LogOutIcon aria-hidden="true" />
                    退出登录
                  </DropdownMenuItem>
                </DropdownMenuGroup>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarMenuItem>
    </SidebarMenu>
  )
}