import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  ArrowLeft,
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
import { Badge } from '@/components/reui/badge';
import { Separator } from '@/components/ui/separator';
import { Skeleton } from '@/components/ui/skeleton';
import { DropdownMenu, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { WorkspaceMenuContent, WorkspaceMenuItem } from '@/components/common/WorkspaceMenu';
import { ContactAvatar } from '@/components/common/ChatAvatar';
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
    staleTime: cachePolicies.mailDetail.staleTime,
    gcTime: cachePolicies.mailDetail.gcTime,
  });

  useEffect(() => {
    onContactChange?.(null);
  }, [onContactChange, id]);

  const record = useMemo<CrmRecord | null>(() => {
    if (crm.isServerBacked && detailQuery.data?.record) {
      return toCrmRecord(detailQuery.data.record);
    }
    return crmRows(crm, kind).find((item) => item.id === id) ?? null;
  }, [crm, detailQuery.data, kind, id]);

  const companyContacts = useMemo<CrmRecord[]>(() => {
    if (detailQuery.data?.companyContacts) {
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
  }, [detailQuery.data, record, kind, crm.contacts]);

  const ownerLabel = useMemo(() => {
    if (!record?.owner) return '未分配';
    if (record.owner === accountEmail) return profile.fullName || accountEmail;
    return record.owner;
  }, [record?.owner, accountEmail, profile.fullName]);

  const primaryEmail = useMemo(() => {
    if (!record) return undefined;
    const emailIdent = record.identities?.find((i) => i.channel === 'email');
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
    await patchCrmTaskApi(task.id, { completed: !task.completedAt }, profile);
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
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-4 p-4 sm:p-6">
        <Skeleton className="h-8 w-36" />
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-64 w-full" />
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
        <div className="w-full rounded-xl border border-border/70 bg-card p-6">
          <h1 className="text-base font-semibold">找不到该客户记录</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            该客户可能已被删除，或当前账号无权查看。
          </p>
        </div>
      </div>
    );
  }

  const mailCount = detailQuery.data?.mailCount;
  const fileCount = detailQuery.data?.fileCount;
  const pendingTaskCount = detailQuery.data?.pendingTaskCount;

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-4 p-4 sm:p-6">
      {/* 7.1 顶部操作栏 */}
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
                onClick={() => {
                  void navigator.clipboard?.writeText(window.location.href);
                  notify.success({ title: '已复制客户链接' });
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

      {/* 7.2 客户摘要 */}
      <div className="flex flex-col justify-between gap-4 rounded-xl border border-border/70 bg-card/60 px-4 py-4 sm:flex-row sm:items-center">
        <div className="flex min-w-0 items-center gap-3.5">
          <ContactAvatar
            identity={record.id}
            displayName={record.name}
            email={primaryEmail ?? record.contact}
            size="lg"
          />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="truncate text-lg font-semibold">{record.name}</h1>
              {record.status && <Badge variant="secondary">{record.status}</Badge>}
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              {kind === 'contact' && record.company && record.companyId && (
                <Button
                  type="button"
                  variant="link"
                  size="xs"
                  className="h-auto p-0 text-xs text-muted-foreground"
                  onClick={() => navigateTo(contactDetailPath(record.companyId!, 'overview', 'company'))}
                >
                  {record.company}
                </Button>
              )}
              {kind === 'company' && (
                <span>{companyContacts.length} 位关联联系人</span>
              )}
              {record.regionLabel && (
                <>
                  <span>·</span>
                  <span>{record.regionLabel}</span>
                </>
              )}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-4 text-sm">
          <div className="flex flex-col items-end">
            <span className="text-xs text-muted-foreground">订单数</span>
            <span className="font-semibold tabular-nums">
              {typeof record.orderCount === 'number' ? record.orderCount : '—'}
            </span>
          </div>
          <Separator orientation="vertical" className="h-7" />
          <div className="flex flex-col items-end">
            <span className="text-xs text-muted-foreground">销售额</span>
            <span className="font-semibold tabular-nums">{formatSalesMetric(record)}</span>
          </div>
          <Separator orientation="vertical" className="h-7" />
          <div className="flex flex-col items-end">
            <span className="text-xs text-muted-foreground">客户等级</span>
            <span className="font-medium">{record.level || '未设置'}</span>
          </div>
        </div>
      </div>

      {/* 7.3 顶部 TAB */}
      <WorkspaceTabs value={tab} onValueChange={(next: string) => switchTab(next as ContactDetailTab)}>
        <WorkspaceTabList aria-label="客户详情标签页">
          <WorkspaceTab value="overview">
            <LayoutGrid className="size-3.5" aria-hidden="true" />
            <span>概览</span>
          </WorkspaceTab>
          <WorkspaceTab value="mail">
            <Mail className="size-3.5" aria-hidden="true" />
            <span>邮件</span>
            {typeof mailCount === 'number' && mailCount > 0 && (
              <Badge variant="secondary" className="ml-1 h-4 px-1 text-[10px]">
                {mailCount}
              </Badge>
            )}
          </WorkspaceTab>
          <WorkspaceTab value="files">
            <FileText className="size-3.5" aria-hidden="true" />
            <span>文件</span>
            {typeof fileCount === 'number' && fileCount > 0 && (
              <Badge variant="secondary" className="ml-1 h-4 px-1 text-[10px]">
                {fileCount}
              </Badge>
            )}
          </WorkspaceTab>
          <WorkspaceTab value="tasks">
            <CheckSquare className="size-3.5" aria-hidden="true" />
            <span>任务</span>
            {typeof pendingTaskCount === 'number' && pendingTaskCount > 0 && (
              <Badge variant="secondary" className="ml-1 h-4 px-1 text-[10px]">
                {pendingTaskCount}
              </Badge>
            )}
          </WorkspaceTab>
        </WorkspaceTabList>

        <WorkspaceTabPanel value="overview" className="mt-4">
          <ContactOverviewTab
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
