import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  ArrowLeft,
  Building2,
  CheckSquare,
  Copy,
  FileText,
  LayoutGrid,
  Mail,
  MoreHorizontal,
  Pencil,
  Star,
  Trash2,
} from 'lucide-react';
import type { LocalProfile, WorkspaceRecord } from '@/app/App';
import { Button } from '@/components/ui/button';
import { Frame, FramePanel } from '@/components/reui/frame';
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
import { useCRM } from '@/features/crm/useCRM';
import {
  crmRows,
  crmStorageKey,
  readCRM,
  saveCRM,
  type CrmRecord,
} from '@/features/crm/crm-browser-store';
import { CustomerEditor } from '@/features/crm/CustomerEditor';
import { ChannelIdentityManager } from '@/features/crm/ChannelIdentityManager';
import { ContactOverviewTab } from '@/features/crm/ContactOverviewTab';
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
  toCrmRecord,
} from '@/services/crm';
import {
  contactDetailPath,
  workspacePaths,
  type ContactDetailTab,
} from '@/config/page-paths';
import { usesExampleData } from '@/config/data-source';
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

export function ContactDetailPage({
  kind,
  id,
  tab,
  accountEmail,
  profile,
  onContactChange,
}: ContactDetailPageProps) {
  const storageKey = crmStorageKey(profile, accountEmail);
  const example = usesExampleData(profile);
  const crm = useCRM(storageKey, profile, accountEmail);
  const scope = crmScopeKey();

  const [editing, setEditing] = useState(false);
  const [managingIdentities, setManagingIdentities] = useState(false);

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
    if (crm.isServerBacked) {
      return detailQuery.data?.record ? toCrmRecord(detailQuery.data.record) : null;
    }
    return crmRows(crm, kind).find((item) => item.id === id) ?? null;
  }, [crm, detailQuery.data, kind, id]);

  const companyContacts = useMemo<CrmRecord[]>(() => {
    if (crm.isServerBacked && detailQuery.data?.companyContacts) {
      return detailQuery.data.companyContacts.map(toCrmRecord);
    }
    if (!record) return [];
    if (kind === 'company') {
      return crm.contacts.filter((c) => c.companyId === record.id);
    }
    if (record.companyId) {
      return crm.contacts.filter((c) => c.companyId === record.companyId && c.id !== record.id);
    }
    return [];
  }, [detailQuery.data, record, kind, crm.contacts, crm.isServerBacked]);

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
    if (record.contact && record.contact.includes('@') && !record.contact.startsWith('@')) {
      return record.contact;
    }
    return undefined;
  }, [record]);

  function switchTab(nextTab: ContactDetailTab) {
    navigateTo(contactDetailPath(id, nextTab, kind));
  }

  async function toggleStarred() {
    if (!record) return;
    const nextStarred = !record.starred;
    if (crm.isServerBacked) {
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

  async function handleSaveNote(nextNote: string) {
    if (!record) return;
    if (crm.isServerBacked) {
      await patchCrmRecordApi(kind, record.id, { note: nextNote || null });
      notify.success({ title: '备注已更新' });
      return;
    }
    const snap = readCRM(storageKey);
    const col = kind === 'company' ? 'companies' : 'contacts';
    saveCRM(
      {
        ...snap,
        [col]: snap[col].map((item) =>
          item.id === record.id ? { ...item, note: nextNote } : item,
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
    if (crm.isServerBacked) {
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
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-4 p-3 sm:p-6" aria-busy="true">
        <div className="flex justify-between gap-2">
          <Skeleton className="h-7 w-32" />
          <Skeleton className="h-7 w-40" />
        </div>
        <Skeleton className="h-28 w-full" />
        <Skeleton className="h-8 w-full max-w-xs" />
        <div className="grid gap-4 md:grid-cols-2">
          <Skeleton className="h-80 w-full" />
          <Skeleton className="h-64 w-full" />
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
            <h1 className="text-base font-semibold">无法加载客户资料</h1>
            <Button variant="outline" size="sm" onClick={() => void detailQuery.refetch()}>
              重试
            </Button>
          </div>
        ) : (
          <div>
            <h1 className="text-base font-semibold">找不到该客户记录</h1>
            <p className="mt-1 text-sm text-muted-foreground">
              该客户可能已被删除，或当前账号无权查看。
            </p>
          </div>
        )}
      </div>
    );
  }

  const mailCount = detailQuery.data?.mailCount;
  const fileCount = detailQuery.data?.fileCount;
  const pendingTaskCount = detailQuery.data?.pendingTaskCount;

  return (
    <div className="@container mx-auto flex w-full min-w-0 max-w-5xl flex-col gap-4 p-3 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => navigateTo(workspacePaths.contacts)}
        >
          <ArrowLeft className="size-4" />
          返回客户列表
        </Button>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={record.starred ? '取消星标' : '标星客户'}
            onClick={() => void toggleStarred()}
          >
            <Star
              className={`size-4 ${record.starred ? 'fill-warning text-warning' : ''}`}
            />
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={() => setEditing(true)}>
            <Pencil className="size-3.5" />
            编辑资料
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
              <WorkspaceMenuItem
                label="复制详情链接"
                icon={Copy}
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(window.location.href);
                    notify.success({ title: '已复制客户链接' });
                  } catch {
                    notify.error({ title: '无法复制客户链接' });
                  }
                }}
              />
              <WorkspaceMenuItem
                label="删除客户"
                icon={Trash2}
                variant="destructive"
                onClick={() => void handleDeleteRecord()}
              />
            </WorkspaceMenuContent>
          </DropdownMenu>
        </div>
      </div>

      <Frame spacing="sm">
        <FramePanel className="grid min-w-0 items-center gap-4 @2xl:grid-cols-[minmax(0,1fr)_minmax(0,40%)]">
          {kind === 'contact' ? (
            <ContactIdentityHeader
              key={record.id}
              identity={record.id}
              name={record.name}
              email={primaryEmail}
              identities={record.identities}
              linked={record.identities?.some((item) => item.linkSource !== 'derived') ? true : null}
              compact
            />
          ) : (
            <div className="flex min-w-0 items-center gap-3">
              <ContactAvatar identity={record.id} displayName={record.name} size="lg" />
              <div className="min-w-0">
                <h1 className="text-lg font-semibold wrap-anywhere">{record.name}</h1>
                <p className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
                  <Building2 className="size-3.5" aria-hidden="true" />
                  {companyContacts.length} 位关联联系人
                </p>
              </div>
            </div>
          )}
          <dl className="grid min-w-0 grid-cols-[1fr_0.8fr_1.4fr] gap-3 text-sm wrap-anywhere">
            <div>
              <dt className="text-xs text-muted-foreground">客户等级</dt>
              <dd className="mt-1 font-medium">{record.level || '未设置'}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">订单数</dt>
              <dd className="mt-1 font-semibold tabular-nums">{record.orderCount ?? '—'}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">销售额</dt>
              <dd className="mt-1 font-semibold tabular-nums">{formatSalesMetric(record)}</dd>
            </div>
          </dl>
        </FramePanel>
      </Frame>

      <WorkspaceTabs value={tab} onValueChange={(next: string) => switchTab(next as ContactDetailTab)}>
        <WorkspaceTabList aria-label="客户详情标签页" className="max-w-full" density="compact">
          <WorkspaceTab value="overview">
            <LayoutGrid className="hidden size-3.5 @md:block" aria-hidden="true" />
            <span>概览</span>
          </WorkspaceTab>
          <WorkspaceTab value="mail">
            <Mail className="hidden size-3.5 @md:block" aria-hidden="true" />
            <span>邮件</span>
            {typeof mailCount === 'number' && mailCount > 0 && (
              <WorkspaceNavigationCount>{mailCount}</WorkspaceNavigationCount>
            )}
          </WorkspaceTab>
          <WorkspaceTab value="files">
            <FileText className="hidden size-3.5 @md:block" aria-hidden="true" />
            <span>文件</span>
            {typeof fileCount === 'number' && fileCount > 0 && (
              <WorkspaceNavigationCount>{fileCount}</WorkspaceNavigationCount>
            )}
          </WorkspaceTab>
          <WorkspaceTab value="tasks">
            <CheckSquare className="hidden size-3.5 @md:block" aria-hidden="true" />
            <span>任务</span>
            {typeof pendingTaskCount === 'number' && pendingTaskCount > 0 && (
              <WorkspaceNavigationCount>{pendingTaskCount}</WorkspaceNavigationCount>
            )}
          </WorkspaceTab>
        </WorkspaceTabList>

        <WorkspaceTabPanel value="overview" className="mt-4">
          <ContactOverviewTab
            key={record.id}
            record={record}
            companyContacts={companyContacts}
            recentTasks={detailQuery.data?.recentTasks ?? []}
            recentCommunications={detailQuery.data?.recentCommunications ?? []}
            ownerLabel={ownerLabel}
            onToggleTask={(t) => void handleToggleTask(t)}
            onSaveNote={handleSaveNote}
            onOpenIdentityManager={() => setManagingIdentities(true)}
            onSwitchTab={switchTab}
          />
        </WorkspaceTabPanel>

        <WorkspaceTabPanel value="mail" className="mt-4">
          <ContactMailTab
            kind={kind}
            recordId={record.id}
            primaryEmail={primaryEmail}
            profile={profile}
          />
        </WorkspaceTabPanel>

        <WorkspaceTabPanel value="files" className="mt-4">
          <ContactFilesTab kind={kind} recordId={record.id} profile={profile} />
        </WorkspaceTabPanel>

        <WorkspaceTabPanel value="tasks" className="mt-4">
          <ContactTasksTab
            kind={kind}
            recordId={record.id}
            profile={profile}
            defaultAssignee={accountEmail}
          />
        </WorkspaceTabPanel>
      </WorkspaceTabs>

      {editing && (
        <CustomerEditor
          type={kind}
          existing={record}
          storageKey={storageKey}
          example={example}
          profile={profile}
          accountEmail={accountEmail}
          close={() => setEditing(false)}
          onCreated={() => {
            void invalidateCrmQueries();
          }}
        />
      )}

      {managingIdentities && (
        <ChannelIdentityManager
          record={record}
          example={example}
          isServerBacked={Boolean(crm.isServerBacked)}
          onUpdated={() => {
            void invalidateCrmQueries();
          }}
          close={() => setManagingIdentities(false)}
        />
      )}
    </div>
  );
}
