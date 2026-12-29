import { contactDetailPath, workspaceSettingsPath } from '@/config/page-paths';
import {
  lazy,
  Suspense,
  useEffect,
  useMemo,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import {
  UsersRound,
  Building2,
  Layers,
  Settings2,
  UserPlus,
  ChevronDown,
  Star,
  ListChecks,
  type LucideIcon,
} from 'lucide-react';
import { WorkspaceNavigationCount } from '@/components/common/WorkspaceNavigation';
import { examplePendingRecordIds } from '@/services/crm';
import { ListError } from '@/components/list';
import type { LocalProfile, WorkspaceRecord } from '@/app/App';
import { WorkspaceDirectory } from '@/components/common/WorkspaceDirectory';
import { DropdownMenu, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { WorkspaceMenuContent, WorkspaceMenuItem } from '@/components/common/WorkspaceMenu';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { useCRM } from '@/features/crm/useCRM';
import {
  contactIdentitiesForRecord,
  crmRows,
  crmStorageKey,
  type CrmRecord,
} from '@/features/crm/crm-browser-store';
import {
  getCrmChannelMeta,
  listCrmSidebarChannels,
  recordHasChannel,
} from '@/features/crm/crm-channels';
import { usesExampleData } from '@/config/data-source';
import { navigateTo } from '@/lib/browser-navigation';
import { getUiViewState, setUiViewState } from '@/lib/query-client';
import { CustomerEditor } from '@/features/crm/CustomerEditor';

type ContactCategory = 'contact' | 'company';

interface CategoryItem {
  id: ContactCategory;
  name: string;
  icon: LucideIcon;
}

export interface ContactsPageProps {
  focusId: string | null;
  onFocusHandled?: Dispatch<SetStateAction<string | null>>;
  onContactChange?: (contact: WorkspaceRecord | null) => void;
  accountEmail: string;
  profile: LocalProfile;
}

const ContactsDataGrid = lazy(() =>
  import('@/features/crm/ContactsDataGrid').then((module) => ({
    default: module.ContactsDataGrid,
  })),
);
const categories: readonly CategoryItem[] = [
  { id: 'contact', name: '联系人', icon: UsersRound },
  { id: 'company', name: '公司', icon: Building2 },
];

export function ContactsPage({
  focusId,
  onFocusHandled,
  onContactChange,
  accountEmail,
  profile,
}: ContactsPageProps) {
  const storageKey = crmStorageKey(profile, accountEmail);
  const example = usesExampleData(profile);
  const crm = useCRM(storageKey, profile, accountEmail);
  const [category, setCategory] = useState<ContactCategory>(() =>
    getUiViewState<ContactCategory>('contacts:category', 'contact'),
  );
  const [channel, setChannel] = useState<string>(() =>
    getUiViewState<string>('contacts:channel', 'all'),
  );
  const [query, setQuery] = useState<string>(() => getUiViewState<string>('contacts:query', ''));
  const [creating, setCreating] = useState<ContactCategory | null>(null);
  const [shortcut, setShortcut] = useState(() => getUiViewState<string>('contacts:shortcut', ''));
  useEffect(() => setUiViewState('contacts:shortcut', shortcut), [shortcut]);
  const [editing, setEditing] = useState<CrmRecord | null>(null);

  useEffect(() => {
    setUiViewState('contacts:category', category);
  }, [category]);
  useEffect(() => {
    setUiViewState('contacts:channel', channel);
  }, [channel]);
  useEffect(() => {
    setUiViewState('contacts:query', query);
  }, [query]);
  useEffect(() => {
    onContactChange?.(null);
  }, [onContactChange]);

  useEffect(() => {
    if (focusId && !crm.isLoading) {
      const type: ContactCategory | null = crm.companies.some(({ id }) => id === focusId)
        ? 'company'
        : crm.contacts.some(({ id }) => id === focusId)
          ? 'contact'
          : null;
      if (type) {
        onFocusHandled?.((current) => (current === focusId ? null : current));
        navigateTo(contactDetailPath(focusId, 'overview', type));
      } else {
        onFocusHandled?.((current) => (current === focusId ? null : current));
      }
    }
  }, [focusId, crm.isLoading, crm.companies, crm.contacts, onFocusHandled]);

  const inCategory = useMemo(
    () => crmRows(crm, category).filter((record) => !record.isChannelProfile),
    [crm, category],
  );
  const sidebarChannels = useMemo(() => listCrmSidebarChannels(inCategory), [inCategory]);

  useEffect(() => {
    if (
      !crm.isLoading &&
      !crm.isError &&
      channel !== 'all' &&
      !sidebarChannels.some((item) => item.id === channel)
    ) {
      setChannel('all');
    }
  }, [sidebarChannels, channel, crm.isLoading, crm.isError]);

  const pending = useMemo(() => {
    if (example) return examplePendingRecordIds(category);
    return new Set(inCategory.filter((item) => item.hasPendingTask).map((item) => item.id));
  }, [category, example, inCategory]);

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return inCategory.filter((item) => {
      if (!recordHasChannel(item, channel)) return false;
      if (shortcut === 'starred' && !item.starred) return false;
      if (shortcut === 'pending' && !pending.has(item.id)) return false;
      if (!q) return true;
      const identityText = contactIdentitiesForRecord(item)
        .map((i) =>
          [i.externalValue, i.displayName, i.channel, getCrmChannelMeta(i.channel).name].join(' '),
        )
        .join(' ');
      return [
        item.id,
        item.externalRef,
        item.name,
        item.company,
        item.contact,
        item.status,
        item.channel,
        item.level,
        item.regionLabel,
        item.owner,
        item.owner === accountEmail ? profile.fullName : '',
        item.note,
        identityText,
      ]
        .join(' ')
        .toLowerCase()
        .includes(q);
    });
  }, [inCategory, channel, query, accountEmail, profile.fullName, shortcut, pending]);

  const clear = (): void => {
    setShortcut('');
    setChannel('all');
    setQuery('');
  };

  return (
    <>
      <WorkspaceDirectory
        sidebarLabel="客户侧栏"
        mainLabel="客户列表"
        collapseBelow={1080}
        shortcuts={{
          label: '快捷筛选',
          rows: [
            {
              id: 'starred',
              name: '星标客户',
              icon: Star,
              count: inCategory.filter((item) => item.starred).length,
            },
            {
              id: 'pending',
              name: '待跟进',
              icon: ListChecks,
              count: inCategory.filter((item) => pending.has(item.id)).length,
            },
          ],
          active: shortcut,
          onSelect: (value) => setShortcut((current) => (current === value ? '' : value)),
        }}
        searchLabel="搜索客户"
        searchPlaceholder="搜索姓名、公司或渠道账号"
        query={query}
        onQueryChange={setQuery}
        categoryLabel="客户类型"
        categories={categories.map((item) => ({
          ...item,
          count:
            item.id === 'contact'
              ? crm.contacts.filter((c) => !c.isChannelProfile).length
              : crm.companies.length,
        }))}
        category={category}
        onCategoryChange={(next: string) => {
          setCategory(next === 'company' ? 'company' : 'contact');
        }}
        channelLabel="沟通渠道"
        channels={[
          { id: 'all', name: '全部渠道', icon: Layers, count: inCategory.length },
          ...sidebarChannels.map((ch) => ({
            ...ch,
            count: inCategory.filter((row) => recordHasChannel(row, ch.id)).length,
          })),
        ]}
        channel={channel}
        onChannelChange={setChannel}
        title={category === 'company' ? '公司' : '联系人'}
        resultText={
          crm.isLoading ? (
            <Skeleton className="h-4 w-8" />
          ) : (
            <WorkspaceNavigationCount>{rows.length}</WorkspaceNavigationCount>
          )
        }
        headerAction={
          <DropdownMenu>
            <DropdownMenuTrigger
              render={<Button type="button" size="sm" disabled={storageKey === null} />}
            >
              <UserPlus aria-hidden="true" />
              新建
              <ChevronDown aria-hidden="true" />
            </DropdownMenuTrigger>
            <WorkspaceMenuContent align="end">
              <WorkspaceMenuItem
                label="新建联系人"
                icon={UserPlus}
                onClick={() => setCreating('contact')}
              />
              <WorkspaceMenuItem
                label="新建公司"
                icon={Building2}
                onClick={() => setCreating('company')}
              />
            </WorkspaceMenuContent>
          </DropdownMenu>
        }
        filtered={channel !== 'all' || Boolean(query || shortcut)}
        onClear={clear}
        demoNote={
          storageKey === null
            ? undefined
            : example
              ? '示例客户'
              : crm.isServerBacked
                ? undefined
                : '客户资料仅保存在当前浏览器'
        }
        sidebarFooter={
          <Button
            variant="ghost"
            size="sm"
            className="mt-auto shrink-0"
            onClick={() => navigateTo(workspaceSettingsPath('crm'))}
          >
            <Settings2 />
            管理标签与来源
          </Button>
        }
      >
        {(search, toolbarHost) =>
          crm.isError && !crm.contacts.length && !crm.companies.length ? (
            <ListError message="无法加载客户列表" onRetry={() => void crm.retry?.()} />
          ) : (
            <Suspense
              fallback={
                <div className="grid gap-3">
                  <Skeleton className="h-9 w-full" />
                  <Skeleton className="h-8 w-full" />
                  <Skeleton className="h-64 w-full" />
                </div>
              }
            >
              <ContactsDataGrid
                key={category}
                filterKey={JSON.stringify([channel, shortcut, query])}
                search={search}
                toolbarHost={toolbarHost}
                rows={rows}
                onSelect={(row: CrmRecord) =>
                  navigateTo(contactDetailPath(row.id, 'overview', row.type))
                }
                type={category}
                onEdit={setEditing}
                accountEmail={accountEmail}
                profile={profile}
                storageKey={storageKey}
              />
            </Suspense>
          )
        }
      </WorkspaceDirectory>
      {creating && (
        <CustomerEditor
          type={creating}
          existing={undefined}
          storageKey={storageKey}
          example={example}
          profile={profile}
          accountEmail={accountEmail}
          close={() => setCreating(null)}
          onCreated={(type: ContactCategory) => {
            setCategory(type);
            clear();
          }}
        />
      )}
      {editing && (
        <CustomerEditor
          type={editing.type ?? category}
          existing={editing}
          storageKey={storageKey}
          example={example}
          profile={profile}
          accountEmail={accountEmail}
          close={() => setEditing(null)}
          onCreated={() => {}}
        />
      )}
    </>
  );
}
