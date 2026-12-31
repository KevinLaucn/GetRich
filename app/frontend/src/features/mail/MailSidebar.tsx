import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  Archive,
  ArrowDownWideNarrow,
  ArrowUpNarrowWide,
  ArrowUpToLine,
  Bell,
  Calendar,
  CalendarDays,
  CalendarRange,
  CircleAlert,
  Clock,
  FileText,
  Inbox,
  Flag,
  ListFilter,
  Mail,
  Paperclip,
  Plus,
  RotateCcw,
  Search,
  Send,
  ShieldBan,
  Star,
  Trash2,
  type LucideIcon,
} from 'lucide-react';
import {
  WorkspaceSplitSidebar,
  WorkspaceSidebarToggleButton,
} from '@/components/common/WorkspaceSplit';
import { WorkspaceNavigation, WorkspaceNavigationCount } from '@/components/common/WorkspaceNavigation';
import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { ActionTooltip } from '@/components/common/ActionTooltip';
import { WorkspaceSearch } from '@/components/common/WorkspaceField';
import { WorkspaceMenuContent, WorkspaceMenuItem } from '@/components/common/WorkspaceMenu';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuRadioGroup,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { MailAccountMenu, type MailAccountMenuOption } from './MailAccountMenu';
import { mailWorkflowLabels } from '@/config/mail-views';
import { isClassifiedMailFolder, isPlannedMailFolder, mailFolderRoutes } from './mail-location';
import {
  ariaShortcut,
  mailNavigationBindings,
  shortcutHint,
} from '@/lib/shortcuts/bindings';
import { hasOpenKeyboardLayer } from '@/lib/focus/modalTabEntry';
import {
  listenForShortcuts,
  matchShortcut,
} from '@/lib/shortcuts/events';

const folderIcons: Record<string, LucideIcon> = {
  inbox: Inbox,
  important: Flag,
  other: Inbox,
  starred: Star,
  drafts: FileText,
  sent: Send,
  scheduled: Clock,
  reminders: Bell,
  all: Mail,
  archive: Archive,
  junk: ShieldBan,
  trash: Trash2,
};

export const MailSidebarToggleButton = WorkspaceSidebarToggleButton;

export interface MailToolbarSearchProps {
  value: string;
  placeholder: string;
  ariaLabel: string;
  onChangeValue: (value: string) => void;
  onCompositionStart?: () => void;
  onCompositionEnd?: (value: string) => void;
  onBlur?: () => void;
}

export function MailToolbarSearch({
  value,
  placeholder,
  ariaLabel,
  onChangeValue,
  onCompositionStart,
  onCompositionEnd,
  onBlur,
}: MailToolbarSearchProps) {
  const [expanded, setExpanded] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const shouldFocus = useRef(false);
  const isOpen = expanded || value.length > 0;

  useEffect(() => {
    if (isOpen && shouldFocus.current) {
      shouldFocus.current = false;
      inputRef.current?.focus();
    }
  }, [isOpen]);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (hasOpenKeyboardLayer()) return;
      if (
        matchShortcut(event, { search: mailNavigationBindings.search }, { allowEditable: true }) !==
        'search'
      ) {
        return;
      }
      event.preventDefault();
      if (isOpen) {
        inputRef.current?.focus();
        inputRef.current?.select();
      } else {
        shouldFocus.current = true;
        setExpanded(true);
      }
    }
    return listenForShortcuts(document, onKeyDown, { capture: true });
  }, [isOpen]);

  if (!isOpen) {
    return (
      <ActionTooltip
        side="bottom"
        label={ariaLabel}
        shortcut={shortcutHint(mailNavigationBindings.search)}
        trigger={
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="text-(--shell-ink-soft) hover:text-(--shell-ink)"
            aria-label={ariaLabel}
            aria-keyshortcuts={ariaShortcut(mailNavigationBindings.search)}
            onClick={() => {
              shouldFocus.current = true;
              setExpanded(true);
            }}
          >
            <Search className="size-4" aria-hidden="true" />
          </Button>
        }
      />
    );
  }

  return (
    <WorkspaceSearch
      ref={inputRef}
      appearance="surface"
      className="mx-search"
      aria-label={ariaLabel}
      aria-keyshortcuts={ariaShortcut(mailNavigationBindings.search)}
      placeholder={placeholder}
      value={value}
      onChange={(event) => onChangeValue(event.target.value)}
      onCompositionStart={onCompositionStart}
      onCompositionEnd={(event) => onCompositionEnd?.(event.currentTarget.value)}
      onBlur={() => {
        onBlur?.();
        if (!value) setExpanded(false);
      }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.key !== 'Escape') return;
        if (value) onChangeValue('');
        setExpanded(false);
      }}
    />
  );
}

export type MailDateRangeFilter = 'all' | 'today' | 'week' | 'month';
export type MailSortOrder = 'newest' | 'oldest' | 'unreadFirst';

export interface MailViewFilter {
  unread: boolean;
  starred: boolean;
  attachments: boolean;
  dateRange: MailDateRangeFilter;
  sort: MailSortOrder;
}

export const DEFAULT_MAIL_VIEW_FILTER: MailViewFilter = {
  unread: false,
  starred: false,
  attachments: false,
  dateRange: 'all',
  sort: 'newest',
};

export function hasActiveMailCondition(filter: MailViewFilter): boolean {
  return filter.unread || filter.starred || filter.attachments || filter.dateRange !== 'all';
}

export function isModifiedMailViewFilter(filter: MailViewFilter): boolean {
  return hasActiveMailCondition(filter) || filter.sort !== 'newest';
}

export function matchesMailDateRange(
  timestampMs: number | null | undefined,
  range: MailDateRangeFilter,
  nowMs: number,
): boolean {
  if (range === 'all') return true;
  if (timestampMs == null || !Number.isFinite(timestampMs)) return false;
  if (range === 'today') {
    const start = new Date(nowMs);
    start.setHours(0, 0, 0, 0);
    return timestampMs >= start.getTime();
  }
  const days = range === 'week' ? 7 : 30;
  return timestampMs >= nowMs - days * 86_400_000;
}

export function applyMailViewFilter<T>(
  items: readonly T[],
  filter: MailViewFilter,
  accessors: {
    unread: (item: T) => boolean;
    starred: (item: T) => boolean;
    attachments: (item: T) => boolean;
    timestampMs: (item: T) => number | null | undefined;
  },
): T[] {
  const nowMs = Date.now();
  const filtered = hasActiveMailCondition(filter)
    ? items.filter((item) => {
        if (filter.unread && !accessors.unread(item)) return false;
        if (filter.starred && !accessors.starred(item)) return false;
        if (filter.attachments && !accessors.attachments(item)) return false;
        if (!matchesMailDateRange(accessors.timestampMs(item), filter.dateRange, nowMs)) return false;
        return true;
      })
    : [...items];

  if (filter.sort === 'newest') return filtered;
  return [...filtered].sort((a, b) => {
    if (filter.sort === 'unreadFirst') {
      const unreadDiff = Number(accessors.unread(b)) - Number(accessors.unread(a));
      if (unreadDiff !== 0) return unreadDiff;
      return (accessors.timestampMs(b) ?? 0) - (accessors.timestampMs(a) ?? 0);
    }
    return (accessors.timestampMs(a) ?? 0) - (accessors.timestampMs(b) ?? 0);
  });
}

const dateRangeOptions: ReadonlyArray<{
  id: MailDateRangeFilter;
  label: string;
  icon: LucideIcon;
}> = [
  { id: 'all', label: '全部时间', icon: Calendar },
  { id: 'today', label: '今天', icon: Clock },
  { id: 'week', label: '最近 7 天', icon: CalendarDays },
  { id: 'month', label: '最近 30 天', icon: CalendarRange },
];

const sortOrderOptions: ReadonlyArray<{
  id: MailSortOrder;
  label: string;
  icon: LucideIcon;
}> = [
  { id: 'newest', label: '最新优先', icon: ArrowDownWideNarrow },
  { id: 'oldest', label: '最早优先', icon: ArrowUpNarrowWide },
  { id: 'unreadFirst', label: '未读优先', icon: ArrowUpToLine },
];

function describeMailViewFilter(filter: MailViewFilter): string {
  const parts: string[] = [];
  if (filter.unread) parts.push('未读');
  if (filter.starred) parts.push('已星标');
  if (filter.attachments) parts.push('含附件');
  if (filter.dateRange !== 'all') {
    const found = dateRangeOptions.find((opt) => opt.id === filter.dateRange);
    if (found) parts.push(found.label);
  }
  if (filter.sort !== 'newest') {
    const found = sortOrderOptions.find((opt) => opt.id === filter.sort);
    if (found) parts.push(found.label);
  }
  return parts.length ? `筛选与排序（${parts.join(' · ')}）` : '筛选与排序';
}

export function MailToolbarFilter({
  value,
  onChange,
}: {
  value: MailViewFilter;
  onChange: (next: MailViewFilter) => void;
}) {
  const active = isModifiedMailViewFilter(value);
  const label = describeMailViewFilter(value);
  return (
    <DropdownMenu>
      <ActionTooltip
        side="bottom"
        label={label}
        trigger={
          <DropdownMenuTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className={
                  active
                    ? 'relative text-primary hover:text-primary'
                    : 'relative text-(--shell-ink-soft) hover:text-(--shell-ink)'
                }
                aria-label={label}
              />
            }
          >
            <ListFilter className="size-4" aria-hidden="true" />
            {active && (
              <span
                aria-hidden="true"
                className="absolute top-1 right-1 size-1.5 rounded-full bg-primary"
              />
            )}
          </DropdownMenuTrigger>
        }
      />
      <WorkspaceMenuContent align="end" aria-label="筛选与排序" className="w-44 min-w-44">
        <DropdownMenuGroup>
          <WorkspaceMenuItem
            kind="checkbox"
            icon={Mail}
            label="仅未读"
            checked={value.unread}
            onCheckedChange={(checked) => onChange({ ...value, unread: Boolean(checked) })}
          />
          <WorkspaceMenuItem
            kind="checkbox"
            icon={Star}
            label="已星标"
            checked={value.starred}
            onCheckedChange={(checked) => onChange({ ...value, starred: Boolean(checked) })}
          />
          <WorkspaceMenuItem
            kind="checkbox"
            icon={Paperclip}
            label="含附件"
            checked={value.attachments}
            onCheckedChange={(checked) => onChange({ ...value, attachments: Boolean(checked) })}
          />
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuRadioGroup
            value={value.dateRange}
            onValueChange={(next: string) =>
              onChange({ ...value, dateRange: next as MailDateRangeFilter })
            }
          >
            {dateRangeOptions.map((option) => (
              <WorkspaceMenuItem
                key={option.id}
                kind="radio"
                icon={option.icon}
                value={option.id}
                label={option.label}
              />
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuRadioGroup
            value={value.sort}
            onValueChange={(next: string) =>
              onChange({ ...value, sort: next as MailSortOrder })
            }
          >
            {sortOrderOptions.map((option) => (
              <WorkspaceMenuItem
                key={option.id}
                kind="radio"
                icon={option.icon}
                value={option.id}
                label={option.label}
              />
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
        {active && (
          <>
            <DropdownMenuSeparator />
            <WorkspaceMenuItem
              icon={RotateCcw}
              label="重置筛选与排序"
              onClick={() => onChange(DEFAULT_MAIL_VIEW_FILTER)}
            />
          </>
        )}
      </WorkspaceMenuContent>
    </DropdownMenu>
  );
}

export function MailToolbarComposeButton({
  onClick,
  disabled = false,
  title,
}: {
  onClick?: () => void;
  disabled?: boolean;
  title?: string;
}) {
  return (
    <ActionTooltip
      side="bottom"
      label={title ?? '写邮件'}
      disabled={disabled}
      trigger={
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="text-(--shell-ink-soft) hover:text-(--shell-ink)"
          aria-label="写邮件"
          disabled={disabled}
          onClick={onClick}
        >
          <Plus className="size-4" aria-hidden="true" />
        </Button>
      }
    />
  );
}

export interface MailSidebarProps {
  folder: string | null;
  onCompose?: () => void;
  onCollapseSidebar?: () => void;
  hasSendFailure?: boolean;
  sendFailureCount?: number;
  onOpenOutbox?: () => void;
  accounts: MailAccountMenuOption[];
  selected?: MailAccountMenuOption | null;
  onAccountChange: (id: string) => void;
  onConnect?: () => void;
  onFolderChange: (folder: string) => void;
  workflowView?: string;
  onWorkflowChange?: (view: string) => void;
  note?: string;
  status?: ReactNode;
  showInboxClassification?: boolean;
  inboxUnreadCount?: number | null;
  draftCount?: number | null;
  junkUnreadCount?: number | null;
  trashUnreadCount?: number | null;
  totalCount?: number | null;
  totalCountDescription?: string;
  importantCount?: number | null;
  readOnly?: boolean;
  canCompose?: boolean;
  composeDisabled?: boolean;
}

export function MailSidebar({
  folder,
  onCompose,
  onCollapseSidebar,
  hasSendFailure = false,
  sendFailureCount = 0,
  onOpenOutbox,
  accounts,
  selected,
  onAccountChange,
  onConnect,
  onFolderChange,
  workflowView,
  onWorkflowChange,
  note,
  status,
  showInboxClassification = true,
  inboxUnreadCount = null,
  draftCount = null,
  junkUnreadCount = null,
  trashUnreadCount = null,
  totalCount = null,
  totalCountDescription,
  importantCount = null,
  readOnly = false,
  canCompose = !readOnly,
  composeDisabled = false,
}: MailSidebarProps) {
  const renderCount = (count: number | null, description?: string) => {
    if (count === null) return null;
    const label = String(count);
    return (
      <WorkspaceNavigationCount title={description}>
        {label}
      </WorkspaceNavigationCount>
    );
  };
  return (
    <WorkspaceSplitSidebar className="mx-nav workspace-split-scroll" aria-label="邮件文件夹">
      <header className="mx-toolbar workspace-split-toolbar mx-nav-header">
        <h2 className="mx-nav-title">邮件</h2>
        {onCollapseSidebar && (
          <MailSidebarToggleButton collapsed={false} onToggle={onCollapseSidebar} />
        )}
      </header>
      <Button
        type="button"
        variant="outline"
        size="lg"
        className="mx-write justify-start gap-2 rounded-full px-3.5 font-normal"
        onClick={onCompose}
        disabled={!canCompose || composeDisabled}
        title={
          !canCompose
            ? '未启用真实邮箱发信'
            : composeDisabled
              ? '暂无可用发件账号'
              : undefined
        }
      >
        <span className="inline-flex size-4.5 shrink-0 items-center justify-center">
          <Plus className="size-3.75" aria-hidden="true" />
        </span>
        <span className="min-w-0 truncate">写邮件</span>
      </Button>
      <div className="mx-account">
        <small>账号</small>
        <MailAccountMenu
          sidebar
          accounts={accounts}
          selected={selected}
          onChange={onAccountChange}
          note={note}
        />
        <WorkspaceAction
          type="button"
          className="mx-connect"
          onClick={onConnect}
          disabled={!onConnect}
        >
          <span className="inline-flex size-4.5 shrink-0 items-center justify-center"><Plus className="size-3.75" aria-hidden="true" /></span>
          <span className="min-w-0 truncate">连接其他账号</span>
        </WorkspaceAction>
      </div>
      <WorkspaceNavigation
        label="邮箱导航"
        current={folder ?? ''}
        onSelect={onFolderChange}
        rows={mailFolderRoutes.filter(([name]) => showInboxClassification || !isClassifiedMailFolder(name)).map(([name, liveView, slug], index) => ({
          id: name,
          name,
          icon: folderIcons[slug] ?? Mail,
          compact: slug !== 'all' && index < 6,
          className: 'mx-folder',
          disabled: isPlannedMailFolder(slug) || (readOnly && !liveView && slug !== 'drafts' && slug !== 'scheduled'),
          title: isPlannedMailFolder(slug)
            ? '暂未开放'
            : slug === 'inbox' && inboxUnreadCount !== null && inboxUnreadCount > 0 ? '收件箱未读邮件数'
              : slug === 'drafts' && draftCount !== null && draftCount > 0 ? '草稿数量'
              : slug === 'junk' && junkUnreadCount !== null && junkUnreadCount > 0 ? '垃圾邮件未读会话数'
              : slug === 'trash' && trashUnreadCount !== null && trashUnreadCount > 0 ? '废纸篓未读会话数'
              : undefined,
          before: name === '所有邮件' ? <small className="mx-nav-section">资料库</small> : null,
          trailing:
            slug === 'inbox' ? renderCount(inboxUnreadCount !== null && inboxUnreadCount > 0 ? inboxUnreadCount : null, '收件箱未读邮件数')
              : slug === 'drafts' ? renderCount(draftCount !== null && draftCount > 0 ? draftCount : null, '草稿数量')
              : slug === 'junk' ? renderCount(junkUnreadCount !== null && junkUnreadCount > 0 ? junkUnreadCount : null, '垃圾邮件未读会话数')
              : slug === 'trash' ? renderCount(trashUnreadCount !== null && trashUnreadCount > 0 ? trashUnreadCount : null, '废纸篓未读会话数')
              : slug === 'sent' && (sendFailureCount > 0 || hasSendFailure) ? (
                <span
                  role={onOpenOutbox ? 'button' : undefined}
                  tabIndex={onOpenOutbox ? 0 : undefined}
                  className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded px-1 py-0.5 text-xs font-medium text-destructive tabular-nums hover:bg-destructive/10"
                  data-mail-folder-send-failure
                  title="查看发送记录"
                  onClick={(event) => {
                    if (!onOpenOutbox) return;
                    event.stopPropagation();
                    onOpenOutbox();
                  }}
                  onKeyDown={(event) => {
                    if (!onOpenOutbox) return;
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      event.stopPropagation();
                      onOpenOutbox();
                    }
                  }}
                >
                  <CircleAlert className="size-3.5" aria-hidden="true" />
                  {sendFailureCount > 0 && <span aria-hidden="true">{sendFailureCount}</span>}
                  <span className="sr-only">
                    {sendFailureCount > 0
                      ? `${sendFailureCount} 封邮件发送失败或退信，点击查看发送记录`
                      : '有发送失败或退信，点击查看发送记录'}
                  </span>
                </span>
              )
              : null,
        }))}
      />
      {onWorkflowChange && (
        <WorkspaceNavigation
          label="邮件工作流"
          current={workflowView ?? ''}
          onSelect={onWorkflowChange}
          rows={mailWorkflowLabels.map((label, index) => ({
            id: label,
            name: label,
            icon: index === 0 ? Mail : Flag,
            className: 'mx-folder',
            before: index === 0 ? <small className="mx-nav-section">工作流</small> : null,
          }))}
        />
      )}
      {status && <small className="mx-demo">{status}</small>}
    </WorkspaceSplitSidebar>
  );
}
