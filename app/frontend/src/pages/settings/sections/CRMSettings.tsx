import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronRight,
  CircleCheck,
  GripVertical,
  ListFilter,
  Mail,
  MoreHorizontal,
  Pencil,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import type { LocalProfile } from '@/app/App';
import { IntegrationBrand } from '@/components/common/IntegrationBrand';
import { Modal } from '@/components/common/Modal';
import { WorkspaceInput } from '@/components/common/WorkspaceField';
import { WorkspaceMenuContent, WorkspaceMenuItem } from '@/components/common/WorkspaceMenu';
import { WorkspaceNavigationCount } from '@/components/common/WorkspaceNavigation';
import { ListError } from '@/components/list/ListError';
import { Badge } from '@/components/reui/badge';
import { Sortable, SortableItem, SortableItemHandle } from '@/components/reui/sortable';
import { Button } from '@/components/ui/button';
import { DialogFooter } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Item, ItemActions, ItemContent, ItemMedia, ItemTitle } from '@/components/ui/item';
import { Separator } from '@/components/ui/separator';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import {
  crmStorageKey,
  readCRM,
  replaceCRMClassification,
  saveCRM,
  validateSourceName,
  type CrmClassificationItem,
} from '@/features/crm/crm-browser-store';
import { useCRM, type UseCrmResult } from '@/features/crm/useCRM';
import { createId } from '@/lib/id';
import { getMemoryCacheScope } from '@/lib/query-client';
import { saveCrmSourcesApi } from '@/services/crm';
import type { ApiContractError } from '@/services/http-client';
import { SettingsGroup, SettingsRow } from '../components/SettingsGroup';
import { ContactLabelsSetting } from './LabelSettings';

export interface CRMSettingsProps {
  profile: LocalProfile;
  accountEmail: string;
}

const SOURCE_CONFLICT = '来源已更新，请关闭后重新打开再试';
const SAVE_ERRORS: Record<string, string> = {
  classification_name_duplicate: '来源名称已存在或由集成服务保留，请换个名称',
  classification_in_use: '来源仍有客户使用，不能删除',
  sources_changed: SOURCE_CONFLICT,
  invalid_source_name: '来源名称应为 1 至 32 个字',
  source_read_only: '来源为只读，无法修改',
};

function sourceIcon(integration: string, className: string) {
  return integration === 'gmail' ? (
    <Mail className={className} aria-hidden="true" />
  ) : (
    <IntegrationBrand id={integration} compact className={className} />
  );
}

function sourceTitle(name: string) {
  return (
    <ItemTitle className="min-w-0 max-w-full">
      <span className="truncate" title={name}>
        {name}
      </span>
    </ItemTitle>
  );
}

function manualSources(sources: CrmClassificationItem[]) {
  return sources.filter((source) => !source.integration);
}

function sameSources(a: CrmClassificationItem[], b: CrmClassificationItem[]) {
  return (
    a.length === b.length &&
    a.every(
      ({ id, name, readOnly }, i) =>
        id === b[i].id && name === b[i].name && !!readOnly === !!b[i].readOnly,
    )
  );
}

function SourceManageModal({
  crm,
  storageKey,
  close,
}: {
  crm: UseCrmResult;
  storageKey: string;
  close: () => void;
}) {
  const [scope] = useState(getMemoryCacheScope);
  const [previous] = useState(() => manualSources(crm.sources));
  const locked = previous.filter((source) => source.readOnly);
  const [items, setItems] = useState(() => previous.filter((source) => !source.readOnly));
  const [draft, setDraft] = useState<CrmClassificationItem | null>(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const editInput = useRef<HTMLInputElement>(null);
  const integrated = crm.sources.filter((source) => source.integration);
  const inUse = useMemo(
    () => new Set([...crm.contacts, ...crm.companies].map((record) => record.sourceId)),
    [crm.contacts, crm.companies],
  );
  const adding = draft && !items.some((item) => item.id === draft.id);
  const busy = saving || !!draft;

  useLayoutEffect(() => {
    if (!draft?.id) return;
    // Wait for the menu to release focus before selecting the inline field.
    const frame = requestAnimationFrame(() => {
      editInput.current?.focus({ preventScroll: true });
      editInput.current?.select();
      editInput.current?.scrollIntoView({ block: 'nearest' });
    });
    return () => cancelAnimationFrame(frame);
  }, [draft?.id]);

  function edit(source: CrmClassificationItem | null) {
    setError('');
    setDraft(source);
  }

  function applyEdit() {
    if (!draft) return items;
    const name = draft.name.trim();
    const normalized = name.normalize('NFKC').trim();
    const existing = [...integrated, ...locked, ...items].map((item) => ({
      ...item,
      name: item.name.normalize('NFKC').trim(),
    }));
    const synced = existing.some(
      (item) =>
        item.integration && !item.inactive && item.name.toLowerCase() === normalized.toLowerCase(),
    );
    const validation = synced
      ? '已由集成服务同步，请使用已有来源'
      : validateSourceName(existing, normalized, draft.id);
    const changed = adding || !items.some((item) => item.id === draft.id && item.name === name);
    if (validation || (changed && Array.from(name).length > 32)) {
      setError(validation || '来源名称不能超过 32 个字');
      editInput.current?.focus();
      return null;
    }
    const next = adding
      ? [...items, { id: draft.id, name }]
      : items.map((item) => (item.id === draft.id ? { ...item, name } : item));
    setItems(next);
    edit(null);
    return next;
  }

  async function save() {
    if (savingRef.current) return;
    const editable = applyEdit();
    if (!editable) return;
    const next = [...locked, ...editable];
    if (sameSources(previous, next)) {
      close();
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setError('');
    try {
      if (scope !== getMemoryCacheScope()) throw new Error('当前账号已切换，请重新打开');
      if (crm.isServerBacked) {
        if (!sameSources(previous, manualSources(crm.sources))) throw new Error(SOURCE_CONFLICT);
        await saveCrmSourcesApi(previous, next);
      } else {
        const latest = readCRM(storageKey);
        if (!sameSources(previous, manualSources(latest.sources))) throw new Error(SOURCE_CONFLICT);
        const sources = [...latest.sources.filter((item) => item.integration), ...next];
        const updated = replaceCRMClassification(latest, 'sources', sources);
        saveCRM({ ...updated, sources }, storageKey);
      }
      if (scope === getMemoryCacheScope()) close();
    } catch (reason) {
      if (scope === getMemoryCacheScope()) {
        const code = (reason as ApiContractError | null)?.code;
        const message = code ? SAVE_ERRORS[code] : reason instanceof Error && reason.message;
        setError(message || '保存来源失败，请重试');
      }
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  function sourceActions(item: CrmClassificationItem) {
    const referenced = inUse.has(item.id);
    return (
      <ItemActions>
        <DropdownMenu>
          <DropdownMenuTrigger
            disabled={busy}
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={item.name + '的更多操作'}
              />
            }
          >
            <MoreHorizontal aria-hidden="true" />
          </DropdownMenuTrigger>
          <WorkspaceMenuContent align="end">
            <WorkspaceMenuItem
              icon={Pencil}
              label="重命名"
              aria-label={'重命名' + item.name}
              onClick={() => edit(item)}
            />
            <WorkspaceMenuItem
              icon={Trash2}
              label="删除"
              variant="destructive"
              disabled={referenced}
              aria-label={referenced ? item.name + '仍有客户使用，不能删除' : '删除' + item.name}
              shortcut={referenced ? '使用中' : undefined}
              onClick={() => {
                setError('');
                setItems((current) => current.filter(({ id }) => id !== item.id));
              }}
            />
          </WorkspaceMenuContent>
        </DropdownMenu>
      </ItemActions>
    );
  }

  const editor = draft && (
    <>
      <ItemContent className="min-w-0">
        <WorkspaceInput
          ref={editInput}
          aria-label="来源名称"
          aria-invalid={!!error}
          className="h-8"
          placeholder="输入来源名称"
          value={draft.name}
          onChange={(event) => edit({ ...draft, name: event.target.value })}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'Enter' || event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              if (event.key === 'Enter') applyEdit();
              else edit(null);
            }
          }}
        />
        {error && (
          <small className="text-destructive" role="alert">
            {error}
          </small>
        )}
      </ItemContent>
      <ItemActions className="gap-0.5">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="确认名称"
          onClick={applyEdit}
        >
          <Check aria-hidden="true" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="取消编辑"
          onClick={() => edit(null)}
        >
          <X aria-hidden="true" />
        </Button>
      </ItemActions>
    </>
  );

  return (
    <Modal
      title="管理来源"
      close={close}
      dismissDisabled={saving}
      footer={
        <DialogFooter>
          {!draft && error && (
            <small
              role="alert"
              className="min-w-0 self-center wrap-anywhere text-destructive sm:me-auto"
            >
              {error}
            </small>
          )}
          <Button type="button" variant="outline" disabled={saving} onClick={close}>
            取消
          </Button>
          <Button type="button" disabled={saving || crm.isError} onClick={save}>
            {saving ? (
              <>
                <Spinner aria-hidden="true" />
                保存中…
              </>
            ) : (
              '保存'
            )}
          </Button>
        </DialogFooter>
      }
    >
      <div className="flex min-w-0 flex-col gap-4">
        <section aria-label="集成服务" className="flex min-w-0 flex-col gap-2">
          <h3 className="flex items-center gap-2 text-sm">
            集成服务
            <WorkspaceNavigationCount>
              {integrated.filter((item) => !item.inactive).length}
            </WorkspaceNavigationCount>
          </h3>
          {integrated.length ? (
            <div className="divide-y divide-border">
              {integrated.map(({ id, name, integration, accounts, inactive }) => {
                const detail = inactive ? '保留历史记录' : accounts?.join(' · ');
                return (
                  <Item key={id} size="xs" className="min-w-0 flex-nowrap px-1 py-1">
                    <ItemMedia>{integration && sourceIcon(integration, 'size-5')}</ItemMedia>
                    <ItemContent className="min-w-0">
                      {sourceTitle(name)}
                      {detail && (
                        <span className="truncate text-xs text-muted-foreground" title={detail}>
                          {detail}
                        </span>
                      )}
                    </ItemContent>
                    <ItemActions>
                      {inactive ? (
                        <Badge variant="secondary">已停用</Badge>
                      ) : (
                        <Badge size="lg" variant="success-light">
                          <CircleCheck aria-hidden="true" />
                          自动同步
                        </Badge>
                      )}
                    </ItemActions>
                  </Item>
                );
              })}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">暂无集成来源</p>
          )}
        </section>
        <Separator />
        <section aria-label="手动添加" className="flex min-w-0 flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="flex items-center gap-2 text-sm">
              手动添加
              <WorkspaceNavigationCount>{locked.length + items.length}</WorkspaceNavigationCount>
            </h3>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => edit({ id: createId('crm-cat'), name: '' })}
            >
              <Plus aria-hidden="true" />
              添加来源
            </Button>
          </div>
          {adding && (
            <Item variant="outline" size="xs" className="flex-nowrap gap-1.5">
              {editor}
            </Item>
          )}
          {!adding && !locked.length && !items.length && (
            <p className="py-4 text-center text-sm text-muted-foreground">暂无手动来源</p>
          )}
          {locked.map(({ id, name }) => (
            <Item key={id} variant="outline" size="xs" className="min-w-0 flex-nowrap">
              <ItemContent className="min-w-0">{sourceTitle(name)}</ItemContent>
              <ItemActions>
                <Badge variant="secondary">只读</Badge>
              </ItemActions>
            </Item>
          ))}
          {items.length > 0 && (
            <Sortable
              value={items}
              onValueChange={setItems}
              getItemValue={(item: CrmClassificationItem) => item.id}
              className="flex min-w-0 flex-col gap-1.5"
            >
              {items.map((item) => (
                <SortableItem
                  key={item.id}
                  value={item.id}
                  disabled={busy && draft?.id !== item.id}
                >
                  <Item variant="outline" size="xs" className="min-w-0 flex-nowrap">
                    {draft?.id === item.id ? (
                      editor
                    ) : (
                      <>
                        <ItemMedia>
                          <SortableItemHandle
                            tabIndex={busy ? -1 : 0}
                            className="text-muted-foreground hover:text-foreground"
                            aria-label={'拖动排序 ' + item.name}
                          >
                            <GripVertical className="size-4" aria-hidden="true" />
                          </SortableItemHandle>
                        </ItemMedia>
                        <ItemContent className="min-w-0">{sourceTitle(item.name)}</ItemContent>
                        {sourceActions(item)}
                      </>
                    )}
                  </Item>
                </SortableItem>
              ))}
            </Sortable>
          )}
        </section>
        {crm.isError && <ListError title="来源加载失败" onRetry={crm.retry} />}
      </div>
    </Modal>
  );
}

function ContactSourcesSetting({ profile, accountEmail }: CRMSettingsProps) {
  const storageKey = crmStorageKey(profile, accountEmail);
  const crm = useCRM(storageKey, profile, accountEmail, true);
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const visible = crm.sources.filter((source) => !source.inactive);
  function close() {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }
  return (
    <>
      <SettingsRow
        title={
          <div className="flex min-w-0 flex-col gap-2.5">
            <span className="flex items-center gap-2 font-medium">
              来源
              {!crm.isLoading && !crm.isError && (
                <WorkspaceNavigationCount>{visible.length}</WorkspaceNavigationCount>
              )}
            </span>
            {crm.isLoading ? (
              <div className="flex flex-wrap items-center gap-2" aria-label="正在读取来源">
                <Skeleton className="h-5 w-12" />
                <Skeleton className="h-5 w-16" />
                <Skeleton className="h-5 w-14" />
              </div>
            ) : visible.length ? (
              <div className="flex flex-wrap items-center gap-2">
                {visible.map(({ id, name, accounts, integration }) => (
                  <Badge
                    key={id}
                    size="lg"
                    variant="outline"
                    className="max-w-full"
                    title={
                      integration
                        ? ['自动同步', ...(accounts ?? [])].join(' · ')
                        : '手动添加 · ' + name
                    }
                  >
                    {integration && sourceIcon(integration, 'size-3.5')}
                    <span className="truncate">{name}</span>
                  </Badge>
                ))}
              </div>
            ) : (
              !crm.isError && <small className="text-muted-foreground">暂无来源</small>
            )}
          </div>
        }
        description={crm.isError ? '读取来源失败，请重试' : undefined}
        loading={crm.isLoading}
      >
        {crm.isError ? (
          <Button type="button" variant="outline" size="sm" onClick={crm.retry}>
            重试
          </Button>
        ) : (
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label="管理客户来源"
            disabled={storageKey === null || crm.isLoading}
            onClick={(event) => {
              trigger.current = event.currentTarget;
              setOpen(true);
            }}
          >
            管理
            <ChevronRight aria-hidden="true" />
          </Button>
        )}
      </SettingsRow>
      {open && storageKey !== null && (
        <SourceManageModal crm={crm} storageKey={storageKey} close={close} />
      )}
    </>
  );
}

export function CRMSettings({ profile, accountEmail }: CRMSettingsProps) {
  return (
    <SettingsGroup id="crm-classifications" title="分类" icon={ListFilter}>
      <ContactLabelsSetting profile={profile} accountEmail={accountEmail} />
      <ContactSourcesSetting
        key={JSON.stringify([accountEmail, profile.dataSource, getMemoryCacheScope()])}
        profile={profile}
        accountEmail={accountEmail}
      />
    </SettingsGroup>
  );
}
