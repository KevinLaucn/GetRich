import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  ArrowLeft,
  Building2,
  CheckSquare,
  Copy,
  FileText,
  LayoutGrid,
  Mail,
  MessageCircle,
  MoreHorizontal,
  Pencil,
  Settings2,
  Star,
  Trash2,
} from 'lucide-react';
import type { LocalProfile, WorkspaceRecord } from '@/app/App';
import { Button } from '@/components/ui/button';
import { useWorkspaceWidth } from '@/hooks/useWorkspaceWidth';
import { useContactConversations } from '@/hooks/useContactConversations';
import { channelNames } from '@/features/records/contact-channels';
import { Badge } from '@/components/reui/badge';
import { DateTimeText } from '@/components/common/datetime/DateTimeText';
import { Frame } from '@/components/reui/frame';
import { Skeleton } from '@/components/ui/skeleton';
import { DropdownMenu, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { WorkspaceMenuContent, WorkspaceMenuItem } from '@/components/common/WorkspaceMenu';
import { ContactAvatar } from '@/components/common/ContactAvatar';
import { ContactIdentityHeader } from '@/components/common/ContactIdentityHeader';
import { WorkspaceNavigationCount } from '@/components/common/WorkspaceNavigation';
import {
  WorkspaceTab,
  WorkspaceTabList,
  WorkspaceTabPanel,
  WorkspaceTabs,
} from '@/components/common/WorkspaceTabs';
import {
  crmRows,
  crmStorageKey,
  readCRM,
  saveCRM,
  subscribeCRM,
  type CrmRecord,
} from '@/features/crm/crm-browser-store';
import { CustomerEditor } from '@/features/crm/CustomerEditor';
import { ChannelIdentityManager } from '@/features/crm/ChannelIdentityManager';
import { ContactOverviewTab } from './ContactOverviewTab';
import { ContactMailTab } from '@/features/crm/ContactMailTab';
import { ContactFilesTab } from '@/features/crm/ContactFilesTab';
import { ContactTasksTab } from '@/features/crm/ContactTasksTab';
import {
  crmScopeKey,
  deleteCrmRecordApi,
  fetchCrmDetailApi,
  invalidateCrmQueries,
  patchCrmRecordApi,
  patchCrmTaskApi,
  resolveCrmMode,
  toCrmRecord,
} from '@/services/crm';
import { contactDetailPath, workspacePaths, type ContactDetailTab } from '@/config/page-paths';
import { navigateTo } from '@/lib/browser-navigation';
import { cachePolicies, queryKeys } from '@/lib/query-client';
import { notify } from '@/components/common/notifications';
import type { CrmTaskDto } from '@/generated/api/types.gen';

export interface ContactDetailPageProps {
  kind: 'contact' | 'company';
  id: string;
  tab: ContactDetailTab;
  accountEmail: string;
  profile: LocalProfile;
  canChat: boolean;
  onContactChange?: (contact: WorkspaceRecord | null) => void;
}

function formatSalesMetric(record: CrmRecord): string {
  const numeric =
    typeof record.sales === 'number'
      ? record.sales
      : record.salesAmount != null
        ? Number(record.salesAmount)
        : NaN;
  if (!Number.isFinite(numeric)) {
    return typeof record.sales === 'string' && record.sales.trim() ? record.sales : '—';
  }
  const currency = record.salesCurrency || 'USD';
  try {
    return new Intl.NumberFormat('zh-CN', {
      style: 'currency',
      currency,
      maximumFractionDigits: 2,
    }).format(numeric);
  } catch {
    return `${currency} ${numeric.toFixed(2)}`;
  }
}

async function copyDetailLink() {
  try {
    await navigator.clipboard.writeText(window.location.href);
    notify.success({ title: '已复制详情链接' });
  } catch {
    notify.error({ title: '无法复制详情链接' });
  }
}

export function ContactDetailPage({
  kind,
  id,
  tab,
  accountEmail,
  profile,
  canChat,
  onContactChange,
}: ContactDetailPageProps) {
  const storageKey = crmStorageKey(profile, accountEmail);
  const mode = resolveCrmMode(profile);
  const example = mode === 'example';
  const live = mode === 'live';
  // Live details already contain the company and its contacts. Only the editor needs the directory.
  const crm = useSyncExternalStore(subscribeCRM, () => readCRM(live ? null : storageKey));
  const scope = crmScopeKey();

  const [editing, setEditing] = useState<CrmRecord | null>(null);
  const [managingIdentities, setManagingIdentities] = useState<string | null>(null);

  const detailQuery = useQuery({
    queryKey: queryKeys.crm.detail(scope, kind, id),
    queryFn: ({ signal }) => fetchCrmDetailApi(kind, id, profile, accountEmail, signal),
    staleTime: cachePolicies.crmDetail.staleTime,
    gcTime: cachePolicies.crmDetail.gcTime,
  });

  useEffect(() => {
    onContactChange?.(null);
  }, [onContactChange, id]);

  const record = useMemo<CrmRecord | null>(() => {
    if (live) {
      return detailQuery.data?.record ? toCrmRecord(detailQuery.data.record) : null;
    }
    return crmRows(crm, kind).find((item) => item.id === id) ?? null;
  }, [live, crm, detailQuery.data, kind, id]);

  const companyContacts = useMemo<CrmRecord[]>(() => {
    if (live) {
      return detailQuery.data?.companyContacts?.map(toCrmRecord) ?? [];
    }
    if (!record) return [];
    if (kind === 'company') {
      return crm.contacts.filter((c) => c.companyId === record.id);
    }
    if (record.companyId) {
      return crm.contacts.filter((c) => c.companyId === record.companyId && c.id !== record.id);
    }
    return [];
  }, [detailQuery.data, record, kind, crm.contacts, live]);

  const ownerLabel = useMemo(() => {
    if (!record?.owner) return '未分配';
    if (record.owner === accountEmail) return profile.fullName || accountEmail;
    return record.owner;
  }, [record?.owner, accountEmail, profile.fullName]);

  const primaryEmail = useMemo(() => {
    if (!record) return undefined;
    const emails = record.identities?.filter((i) => i.channel === 'email');
    const emailIdent = emails?.find((i) => i.isPrimary) ?? emails?.[0];
    if (emailIdent) return emailIdent.externalValue;
    if (record.isChannelProfile) return undefined;
    if (record.contact && record.contact.includes('@') && !record.contact.startsWith('@')) {
      return record.contact;
    }
    return undefined;
  }, [record]);

  const { ref: frame, width } = useWorkspaceWidth();
  const compact = width < 720;
  const toolbarActions = width < 960;
  const [createTaskFor, setCreateTaskFor] = useState<string | null>(null);
  const [profileId, setProfileId] = useState<string | null>(null);
  const showProfile = compact && tab === 'overview' && profileId === id;
  const social = useMemo(
    () =>
      (record?.identities ?? []).filter(
        (item) =>
          item.channel !== 'email' &&
          item.externalValue &&
          (!live || (item.identityScope && item.integrationAccountId)),
      ),
    [record, live],
  );
  const { items: conversations } = useContactConversations({
    live,
    enabled: kind === 'contact' && (example || (live && canChat)) && social.length > 0,
    identities: social,
  });

  const origin = window.history.state?.contactOrigin;
  const originPage = typeof origin === 'string' ? origin.split('?')[0] : '';
  const fromInbox = originPage === workspacePaths.mail || originPage === workspacePaths.chat;
  function switchTab(nextTab: ContactDetailTab | 'profile' | 'newTask') {
    setCreateTaskFor(nextTab === 'newTask' ? id : null);
    if (nextTab === 'newTask') nextTab = 'tasks';
    setProfileId(nextTab === 'profile' ? id : null);
    if (nextTab === 'profile') nextTab = 'overview';
    if (nextTab === tab) return;
    navigateTo(contactDetailPath(id, nextTab, kind), {
      state: fromInbox ? { contactOrigin: origin } : null,
    });
  }

  async function toggleStarred() {
    if (!record) return;
    const nextStarred = !record.starred;
    if (live) {
      try {
        await patchCrmRecordApi(kind, record.id, { starred: nextStarred });
      } catch {
        notify.error({ title: '更新星标失败' });
      }
      return;
    }
    const snap = readCRM(storageKey);
    const col = kind === 'company' ? 'companies' : 'contacts';
    saveCRM(
      {
        ...snap,
        [col]: snap[col].map((item) =>
          item.id === record.id ? { ...item, starred: nextStarred } : item,
        ),
      },
      storageKey,
    );
  }

  async function handleSaveNote(nextNote: string, original: CrmRecord) {
    if (!record || record.id !== original.id) throw new Error('contact_changed');
    if (live) {
      await patchCrmRecordApi(kind, record.id, {
        note: nextNote || null,
        expectedUpdatedAt: original.updatedAt,
      });
      notify.success({ title: '备注已更新' });
      return;
    }
    const snap = readCRM(storageKey);
    const col = kind === 'company' ? 'companies' : 'contacts';
    const current = snap[col].find((item) => item.id === original.id);
    if (!current || current.note !== original.note) throw new Error('contact_changed');
    saveCRM(
      {
        ...snap,
        [col]: snap[col].map((item) =>
          item.id === original.id ? { ...item, note: nextNote } : item,
        ),
      },
      storageKey,
    );
    notify.success({ title: '备注已更新' });
  }

  async function handleToggleTask(task: CrmTaskDto) {
    try {
      await patchCrmTaskApi(task.id, { completed: !task.completedAt }, profile);
    } catch {
      notify.error({ title: '更新任务失败' });
    }
  }

  async function handleDeleteRecord() {
    if (!record) return;
    if (live) {
      try {
        await deleteCrmRecordApi(kind, record.id);
        notify.success({ title: '已删除客户记录' });
        navigateTo(workspacePaths.contacts);
      } catch {
        notify.error({ title: '删除失败' });
      }
      return;
    }
    const snap = readCRM(storageKey);
    const col = kind === 'company' ? 'companies' : 'contacts';
    saveCRM(
      {
        ...snap,
        [col]: snap[col].filter((item) => item.id !== record.id),
      },
      storageKey,
    );
    notify.success({ title: '已删除客户记录' });
    navigateTo(workspacePaths.contacts);
  }

  if (detailQuery.isLoading && !record) {
    return (
      <div
        className="workspace-split flex flex-col"
        data-sheet-edges="start end"
        ref={frame}
        data-compact={compact || undefined}
        aria-busy="true"
      >
        <header className="workspace-split-toolbar workspace-pane-header">
          <Skeleton className="h-7 w-32" />
          <Skeleton className="h-7 w-32" />
        </header>
        <div
          className="workspace-content-width workspace-pane-inset flex flex-col gap-4"
          data-content-width="page"
        >
          <Skeleton className={compact ? 'h-35' : 'h-24'} />
          <Skeleton className="h-8 w-full max-w-xs" />
          <div
            className={
              compact ? 'grid gap-4' : 'grid grid-cols-[minmax(18rem,1fr)_minmax(0,1.9fr)] gap-4'
            }
          >
            {!compact && <Skeleton className="h-80" />}
            <div className="grid content-start gap-4">
              <Skeleton className="h-24" />
              <Skeleton className="h-64" />
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (!record) {
    return (
      <div className="mx-auto flex w-full max-w-3xl flex-col items-start gap-4 p-6">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => navigateTo(workspacePaths.contacts)}
        >
          <ArrowLeft className="size-4" />
          返回客户列表
        </Button>
        {detailQuery.isError ? (
          <div className="flex flex-wrap items-center gap-3" role="alert">
            <h1 className="text-base font-semibold">
              无法加载{kind === 'contact' ? '联系人' : '公司'}资料
            </h1>
            <Button variant="outline" size="sm" onClick={() => void detailQuery.refetch()}>
              重试
            </Button>
          </div>
        ) : (
          <div>
            <h1 className="text-base font-semibold">
              找不到该{kind === 'contact' ? '联系人' : '公司'}
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">
              记录可能已被删除，或当前账号无权查看。
            </p>
          </div>
        )}
      </div>
    );
  }

  const mailCount = detailQuery.data?.mailCount;
  const fileCount = detailQuery.data?.fileCount;
  const pendingTaskCount = detailQuery.data?.pendingTaskCount;
  const channelProfile = kind === 'contact' && record.isChannelProfile === true;

  const identityActions = !channelProfile && (
    <>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label={record.starred ? '取消星标' : '标星客户'}
        onClick={() => void toggleStarred()}
      >
        <Star className={`size-4 ${record.starred ? 'fill-warning text-warning' : ''}`} />
      </Button>

      {record.level && (
        <Badge
          size="sm"
          className="max-w-full"
          variant={/vip|重点|核心/i.test(record.level) ? 'warning-light' : 'secondary'}
        >
          <span className="truncate">{record.level}</span>
        </Badge>
      )}
    </>
  );
  const communicationActions = kind === 'contact' && (
    <>
      {conversations.length > 1 ? (
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button size="sm" variant="outline" aria-label="发消息" />}>
            <MessageCircle />
            <span className="hidden @md/workspace-split:inline">发消息</span>
          </DropdownMenuTrigger>
          <WorkspaceMenuContent align="end">
            {conversations.map((item) => (
              <WorkspaceMenuItem
                key={item.id}
                label={[
                  channelNames[item.identity.channel] || item.identity.channel,
                  item.account,
                  item.name,
                ]
                  .filter(Boolean)
                  .join(' · ')}
                onClick={item.open}
              />
            ))}
          </WorkspaceMenuContent>
        </DropdownMenu>
      ) : (
        conversations.length === 1 && (
          <Button size="sm" variant="outline" aria-label="发消息" onClick={conversations[0].open}>
            <MessageCircle />
            <span className="hidden @md/workspace-split:inline">发消息</span>
          </Button>
        )
      )}
      {primaryEmail && (
        <Button
          size="sm"
          aria-label="写邮件"
          onClick={() =>
            navigateTo(workspacePaths.mail + '?to=' + encodeURIComponent(primaryEmail))
          }
        >
          <Mail />
          <span className="hidden @md/workspace-split:inline">写邮件</span>
        </Button>
      )}
    </>
  );

  return (
    <div
      ref={frame}
      className="workspace-split flex flex-col"
      data-sheet-edges="start end"
      data-compact={compact || undefined}
    >
      <header className="workspace-split-toolbar workspace-pane-header">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => navigateTo(fromInbox ? origin : workspacePaths.contacts)}
        >
          <ArrowLeft className="size-4" />
          <span className="@max-sm/workspace-split:sr-only">
            {fromInbox
              ? originPage === workspacePaths.mail
                ? '返回邮件'
                : '返回聊天'
              : '返回客户列表'}
          </span>
        </Button>
        <div className="flex items-center gap-1">
          {toolbarActions && communicationActions}
          {channelProfile ? (
            <Button type="button" variant="ghost" size="sm" onClick={copyDetailLink}>
              <Copy aria-hidden="true" />
              <span className="@max-md/workspace-split:sr-only">复制详情链接</span>
            </Button>
          ) : (
            <div className="flex items-center gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => setEditing(record)}>
                <Pencil className="size-3.5" />
                <span className="@max-xl/workspace-split:sr-only">编辑资料</span>
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button type="button" variant="ghost" size="icon-sm" aria-label="更多操作" />
                  }
                >
                  <MoreHorizontal className="size-4" />
                </DropdownMenuTrigger>
                <WorkspaceMenuContent align="end">
                  {kind === 'contact' && (example || live) && (
                    <WorkspaceMenuItem
                      label="管理渠道账号"
                      icon={Settings2}
                      onClick={() => setManagingIdentities(record.id)}
                    />
                  )}
                  <WorkspaceMenuItem label="复制详情链接" icon={Copy} onClick={copyDetailLink} />
                  <WorkspaceMenuItem
                    label="删除客户"
                    icon={Trash2}
                    variant="destructive"
                    onClick={() => void handleDeleteRecord()}
                  />
                </WorkspaceMenuContent>
              </DropdownMenu>
            </div>
          )}
        </div>
      </header>

      <div className="workspace-split-scroll workspace-scroll-no-gutter">
        <div
          className="workspace-content-width workspace-pane-inset flex flex-col gap-4"
          data-content-width="page"
        >
          <Frame spacing="sm">
            <div
              className={compact ? 'grid min-w-0 gap-3 p-3' : 'flex min-w-0 items-center gap-4 p-4'}
            >
              <div className="min-w-0 flex-1">
                {kind === 'contact' ? (
                  <ContactIdentityHeader
                    key={record.id}
                    identity={record.id}
                    name={record.name}
                    email={primaryEmail}
                    subtitle={
                      [record.company, record.regionLabel].filter(Boolean).join(' · ') ||
                      primaryEmail
                    }
                    actions={identityActions}
                    compact
                  />
                ) : (
                  <div className="flex min-w-0 items-center gap-3">
                    <ContactAvatar identity={record.id} displayName={record.name} size="lg" />
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1">
                        <h1 className="text-lg font-semibold wrap-anywhere">{record.name}</h1>
                        {identityActions}
                      </div>
                      <p className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
                        <Building2 className="size-3.5" aria-hidden="true" />
                        {companyContacts.length} 位关联联系人
                      </p>
                    </div>
                  </div>
                )}
              </div>
              {!channelProfile && (
                <dl className="grid min-w-0 flex-1 grid-cols-[1.2fr_0.8fr_1.2fr] divide-x text-sm wrap-anywhere">
                  <div className="pe-3">
                    <dt className="text-xs text-muted-foreground">累计销售额</dt>
                    <dd className="mt-1 font-semibold tabular-nums">{formatSalesMetric(record)}</dd>
                  </div>
                  <div className="px-3">
                    <dt className="text-xs text-muted-foreground">订单数</dt>
                    <dd className="mt-1 font-semibold tabular-nums">{record.orderCount ?? '—'}</dd>
                  </div>
                  <div className="ps-3">
                    <dt className="text-xs text-muted-foreground">上次沟通</dt>
                    <dd className="mt-1 font-semibold tabular-nums">
                      <DateTimeText
                        value={record.lastContactAt || record.lastContact}
                        mode="compact"
                        fallback="—"
                      />
                    </dd>
                  </div>
                </dl>
              )}
              {!toolbarActions && (
                <div className="flex items-center gap-2 empty:hidden">{communicationActions}</div>
              )}
            </div>
          </Frame>

          <WorkspaceTabs
            value={showProfile ? 'profile' : tab}
            onValueChange={(next: string) => switchTab(next as ContactDetailTab | 'profile')}
          >
            <WorkspaceTabList
              aria-label={kind === 'contact' ? '联系人详情标签页' : '公司详情标签页'}
              className="max-w-full"
              density="compact"
            >
              <WorkspaceTab value="overview">
                <LayoutGrid className="hidden size-3.5 @2xl:block" aria-hidden="true" />
                <span>概览</span>
              </WorkspaceTab>
              {compact && <WorkspaceTab value="profile">资料</WorkspaceTab>}
              <WorkspaceTab value="mail">
                <Mail className="hidden size-3.5 @2xl:block" aria-hidden="true" />
                <span>邮件</span>
                {width >= 440 && typeof mailCount === 'number' && mailCount > 0 && (
                  <WorkspaceNavigationCount>{mailCount}</WorkspaceNavigationCount>
                )}
              </WorkspaceTab>
              <WorkspaceTab value="files">
                <FileText className="hidden size-3.5 @2xl:block" aria-hidden="true" />
                <span>文件</span>
                {width >= 440 && typeof fileCount === 'number' && fileCount > 0 && (
                  <WorkspaceNavigationCount>{fileCount}</WorkspaceNavigationCount>
                )}
              </WorkspaceTab>
              <WorkspaceTab value="tasks">
                <CheckSquare className="hidden size-3.5 @2xl:block" aria-hidden="true" />
                <span>任务</span>
                {width >= 440 && typeof pendingTaskCount === 'number' && pendingTaskCount > 0 && (
                  <WorkspaceNavigationCount>{pendingTaskCount}</WorkspaceNavigationCount>
                )}
              </WorkspaceTab>
            </WorkspaceTabList>

            <WorkspaceTabPanel value={showProfile ? 'profile' : 'overview'} className="mt-2">
              <ContactOverviewTab
                key={record.id}
                pane={compact ? (showProfile ? 'profile' : 'activity') : 'both'}
                record={record}
                companyContacts={companyContacts}
                mode={mode}
                canChat={canChat}
                primaryEmail={primaryEmail}
                recentTasks={detailQuery.data?.recentTasks ?? []}
                pendingTaskCount={pendingTaskCount}
                recentCommunications={detailQuery.data?.recentCommunications ?? []}
                ownerLabel={ownerLabel}
                onToggleTask={(t) => void handleToggleTask(t)}
                onSaveNote={handleSaveNote}
                onSwitchTab={switchTab}
              />
            </WorkspaceTabPanel>

            <WorkspaceTabPanel value="mail" className="mt-2">
              <ContactMailTab
                kind={kind}
                recordId={record.id}
                primaryEmail={primaryEmail}
                profile={profile}
              />
            </WorkspaceTabPanel>

            <WorkspaceTabPanel value="files" className="mt-2">
              <ContactFilesTab kind={kind} recordId={record.id} profile={profile} />
            </WorkspaceTabPanel>

            <WorkspaceTabPanel value="tasks" className="mt-2">
              <ContactTasksTab
                key={createTaskFor === id ? 'new' : 'list'}
                kind={kind}
                recordId={record.id}
                profile={profile}
                defaultAssignee={accountEmail}
                initiallyCreating={createTaskFor === id}
              />
            </WorkspaceTabPanel>
          </WorkspaceTabs>
        </div>
      </div>

      {editing?.id === record.id && editing.type === kind && !channelProfile && (
        <CustomerEditor
          type={kind}
          existing={editing}
          storageKey={storageKey}
          example={example}
          profile={profile}
          accountEmail={accountEmail}
          close={() => setEditing(null)}
          onCreated={() => {
            void invalidateCrmQueries();
          }}
        />
      )}

      {managingIdentities === record.id && !channelProfile && kind === 'contact' && (
        <ChannelIdentityManager
          record={record}
          example={example}
          isServerBacked={live}
          onUpdated={() => {
            void invalidateCrmQueries();
          }}
          close={() => setManagingIdentities(null)}
        />
      )}
    </div>
  );
}
