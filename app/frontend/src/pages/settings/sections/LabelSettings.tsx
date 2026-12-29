import { Spinner } from '@/components/ui/spinner';
import { useEffect, useRef, useState } from 'react';
import { onlineManager } from '@tanstack/react-query';
import {
  Check,
  ChevronRight,
  GripVertical,
  MoreHorizontal,
  Palette,
  Pencil,
  Plus,
  Tag,
  Trash2,
  X,
} from 'lucide-react';
import type { LocalProfile } from '@/app/App';
import { Modal } from '@/components/common/Modal';
import { WorkspaceInput } from '@/components/common/WorkspaceField';
import { WorkspaceMenuContent, WorkspaceMenuItem } from '@/components/common/WorkspaceMenu';
import { WorkspaceNavigationCount } from '@/components/common/WorkspaceNavigation';
import { Badge } from '@/components/reui/badge';
import { Sortable, SortableItem, SortableItemHandle } from '@/components/reui/sortable';
import { Button } from '@/components/ui/button';
import { DialogFooter } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Item, ItemActions, ItemContent, ItemMedia } from '@/components/ui/item';
import { Skeleton } from '@/components/ui/skeleton';
import { usesExampleData } from '@/config/data-source';
import { exampleMailLabels } from '@/features/mail/data/mail-labels';
import { createId } from '@/lib/id';
import {
  appQueryClient,
  getActiveCacheScopeKey,
  getMemoryCacheScope,
  queryKeys,
} from '@/lib/query-client';
import type { ApiContractError } from '@/services/http-client';
import {
  LABEL_COLOR_OPTIONS,
  createWorkspaceLabel,
  deleteWorkspaceLabel,
  reorderWorkspaceLabels,
  resolveLabelBadgeVariant,
  updateWorkspaceLabel,
  useWorkspaceLabels,
  type LabelColorToken,
  type WorkspaceLabel,
} from '@/services/labels';
import { SettingsGroup, SettingsRow } from '../components/SettingsGroup';

export interface LabelSettingsProps {
  profile: LocalProfile;
}

interface LabelDraftItem {
  id: string;
  name: string;
  colorToken: LabelColorToken | string;
}

const LABEL_CONFLICT = '工作区标签已被其他人修改，请关闭后重新打开再试';
const DUPLICATE_LABEL = '存在重复的标签名称，请修改后重试';
const LABEL_LENGTH_ERROR = '标签名称不能超过 40 个字符';

function LabelBadge({ item }: { item: LabelDraftItem }) {
  return (
    <Badge
      variant={resolveLabelBadgeVariant(item.colorToken)}
      size="lg"
      className="max-w-full"
      title={item.name}
    >
      <span className="truncate">{item.name}</span>
    </Badge>
  );
}

function LabelColorMenu({
  item,
  disabled,
  onChange,
}: {
  item: LabelDraftItem;
  disabled: boolean;
  onChange: (color: LabelColorToken) => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        disabled={disabled}
        render={
          <Button
            size="icon-sm"
            title="更换颜色"
            aria-label={`更换${item.name || '新标签'}颜色`}
            variant="ghost"
            disabled={disabled}
          />
        }
      >
        <Palette aria-hidden="true" />
      </DropdownMenuTrigger>
      <WorkspaceMenuContent align="end">
        {LABEL_COLOR_OPTIONS.map(({ token, badgeVariant, label }) => (
          <WorkspaceMenuItem key={token} rowId={token} onClick={() => onChange(token)}>
            <Badge variant={badgeVariant} size="lg">
              {label}
            </Badge>
            {item.colorToken === token && <Check className="ms-auto" aria-hidden="true" />}
          </WorkspaceMenuItem>
        ))}
      </WorkspaceMenuContent>
    </DropdownMenu>
  );
}

function sameLabel(a: LabelDraftItem, b: LabelDraftItem) {
  return a.id === b.id && a.name === b.name && a.colorToken === b.colorToken;
}

function labelPatch(before: LabelDraftItem, draft: LabelDraftItem, current?: LabelDraftItem) {
  const patch: Partial<Pick<LabelDraftItem, 'name' | 'colorToken'>> = {};
  for (const field of ['name', 'colorToken'] as const) {
    if (draft[field] === before[field] || draft[field] === current?.[field]) continue;
    if (before[field] !== current?.[field]) throw new Error(LABEL_CONFLICT);
    patch[field] = draft[field];
  }
  return patch;
}

function labelOrder(
  before: Map<string, LabelDraftItem>,
  draft: LabelDraftItem[],
  current: Map<string, WorkspaceLabel>,
): string[] | undefined {
  const wanted = draft.map((item) => item.id).filter((id) => current.has(id) || !before.has(id));
  const selected = new Set(wanted);
  // Creation already appends. Only a change in relative order needs a reorder request.
  const added = wanted.filter((id) => !before.has(id));
  const initial = [...before.keys()].filter((id) => selected.has(id)).concat(added);
  if (initial.every((id, i) => id === wanted[i])) return;
  const latest = [...current.keys()]
    .filter((id) => !before.has(id) || selected.has(id))
    .concat(added);
  const shared = latest.filter((id) => selected.has(id));
  if (shared.every((id, i) => id === wanted[i])) return;
  if (shared.some((id, i) => id !== initial[i])) throw new Error(LABEL_CONFLICT);
  // Leave concurrent additions in their latest slots, including in the middle of the list.
  let index = 0;
  return latest.map((id) => (selected.has(id) ? wanted[index++] : id));
}

function LabelManageModal({
  entries,
  onClose,
  refetch,
  contact = false,
}: {
  entries: readonly WorkspaceLabel[];
  onClose: () => void;
  refetch: ReturnType<typeof useWorkspaceLabels>['refetch'];
  contact?: boolean;
}) {
  const [items, setItems] = useState<LabelDraftItem[]>(() =>
    entries.map((entry) => ({
      id: entry.id,
      name: entry.name,
      colorToken: entry.colorToken,
    })),
  );
  const [editing, setEditing] = useState<LabelDraftItem | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [scope] = useState(getMemoryCacheScope);
  // Advance only for confirmed writes. A background refresh must never become the draft baseline.
  const baseline = useRef(items);
  const savingRef = useRef(false);
  useEffect(
    () => () => {
      savingRef.current = false;
    },
    [],
  );
  useEffect(() => {
    if (!editing?.id) return;
    const frame = requestAnimationFrame(() => {
      input.current?.focus({ preventScroll: true });
      input.current?.select();
      input.current?.scrollIntoView({ block: 'nearest' });
    });
    return () => cancelAnimationFrame(frame);
  }, [editing?.id]);

  function beginEdit(item?: LabelDraftItem) {
    setError('');
    setEditing(item ?? { id: 'new', name: '', colorToken: 'blue' });
  }

  function cancelEdit() {
    setError('');
    setEditing(null);
  }

  function confirmEdit() {
    if (!editing) return items;
    const name = editing.name.trim();
    const duplicate = items.some(
      (item) => item.id !== editing.id && item.name.trim().toLowerCase() === name.toLowerCase(),
    );
    const invalid = !name
      ? '请输入标签名称'
      : Array.from(name).length > 40
        ? LABEL_LENGTH_ERROR
        : duplicate
          ? DUPLICATE_LABEL
          : '';
    if (invalid) {
      setError(invalid);
      input.current?.focus();
      return null;
    }
    const updated =
      editing.id === 'new'
        ? [...items, { ...editing, id: createId('lbl'), name }]
        : items.map((item) => (item.id === editing.id ? { ...editing, name } : item));
    setItems(updated);
    cancelEdit();
    return updated;
  }

  async function handleSave(): Promise<void> {
    if (savingRef.current) return;
    const confirmed = confirmEdit();
    if (!confirmed) return;
    const draft = confirmed.map((item) => ({ ...item }));
    if (
      draft.length === baseline.current.length &&
      draft.every((item, i) => sameLabel(item, baseline.current[i]))
    ) {
      onClose();
      return;
    }
    const before = new Map(baseline.current.map((item) => [item.id, item]));
    const checkSession = () => {
      if (!savingRef.current || scope !== getMemoryCacheScope())
        throw new Error('账号已切换，请重新打开标签管理');
      if (!onlineManager.isOnline()) throw new Error('网络已断开，请重新连接后再试');
    };
    // Each label write awaits invalidation of this active query. Recheck its result before
    // the next write without waiting for a React render or issuing another GET.
    const latest = () => {
      checkSession();
      const key = queryKeys.labels.list(getActiveCacheScopeKey() || scope);
      const query = appQueryClient.getQueryState<WorkspaceLabel[]>(key);
      if (!query?.data || query.status !== 'success' || query.isInvalidated) {
        throw new Error('读取标签失败，请重试');
      }
      return new Map(query.data.map((item) => [item.id, item]));
    };
    savingRef.current = true;
    setSaving(true);
    setError('');
    try {
      checkSession();
      await refetch({ throwOnError: true });
      const current = latest();
      const retained = new Set(draft.map((item) => item.id));
      const removed = [...before.values()].filter((item) => !retained.has(item.id));
      // Check all conflicts before the first destructive write.
      for (const item of removed) {
        const live = current.get(item.id);
        if (live && !sameLabel(item, live)) throw new Error(LABEL_CONFLICT);
      }
      const names = new Set(
        [...current.values()]
          .filter((item) => !before.has(item.id))
          .map((item) => item.name.trim().toLowerCase()),
      );
      for (const item of draft) {
        const prev = before.get(item.id);
        const live = current.get(item.id);
        if (prev) labelPatch(prev, item, live);
        if (prev && !live) continue;
        const name = (live && prev?.name === item.name ? live.name : item.name)
          .trim()
          .toLowerCase();
        if (names.has(name)) throw new Error(DUPLICATE_LABEL);
        names.add(name);
      }
      const needsReorder = labelOrder(before, draft, current);
      for (const item of removed) {
        const live = latest().get(item.id);
        if (live) {
          if (!sameLabel(item, live)) throw new Error(LABEL_CONFLICT);
          await deleteWorkspaceLabel(item.id);
        }
        before.delete(item.id);
      }
      for (const item of draft) {
        const prev = before.get(item.id);
        if (!prev) {
          checkSession();
          const created = await createWorkspaceLabel({
            name: item.name,
            colorToken: item.colorToken,
          });
          const tempId = item.id;
          item.id = created.id;
          before.set(created.id, created);
          setItems((rows) => rows.map((row) => (row.id === tempId ? created : row)));
        } else if (!sameLabel(prev, item)) {
          const patch = labelPatch(prev, item, latest().get(item.id));
          if (patch.name || patch.colorToken) await updateWorkspaceLabel(item.id, patch);
          before.set(item.id, item);
        }
      }
      const order = needsReorder && labelOrder(before, draft, latest());
      if (order) await reorderWorkspaceLabels(order);
      if (scope === getMemoryCacheScope()) onClose();
    } catch (reason: unknown) {
      const error = reason as ApiContractError | null;
      const code = error?.code;
      if (error?.status === 403) {
        setError('当前账号无权管理标签');
      } else if (error?.status === 401) {
        setError('登录已失效，请重新登录');
      } else if (code === 'label_in_use') {
        setError('标签仍在使用中，请先解除关联再删除');
      } else if (code === 'label_name_duplicate') {
        setError(DUPLICATE_LABEL);
      } else if (code === 'label_name_invalid') {
        setError(LABEL_LENGTH_ERROR);
      } else {
        setError((!code && reason instanceof Error && reason.message) || '保存标签失败，请重试');
      }
    } finally {
      baseline.current = [...before.values()];
      savingRef.current = false;
      setSaving(false);
    }
  }

  const addLabel = (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className={contact ? undefined : 'w-full border-dashed text-muted-foreground'}
      disabled={saving || !!editing}
      onClick={() => beginEdit()}
    >
      <Plus aria-hidden="true" />
      添加标签
    </Button>
  );

  const editor = editing && (
    <>
      <ItemContent className="min-w-0">
        <WorkspaceInput
          ref={input}
          aria-label="标签名称"
          aria-invalid={!!error}
          disabled={saving}
          className="h-8"
          placeholder="输入标签名称"
          value={editing.name}
          onChange={(event) => {
            setError('');
            setEditing({ ...editing, name: event.target.value });
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'Enter' || event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              if (event.key === 'Enter') confirmEdit();
              else cancelEdit();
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
        <Badge variant={resolveLabelBadgeVariant(editing.colorToken)} size="xl" className="p-0">
          <LabelColorMenu
            item={editing}
            disabled={saving}
            onChange={(colorToken) => setEditing({ ...editing, colorToken })}
          />
        </Badge>
        <Button variant="ghost" size="icon-sm" aria-label="确认名称" onClick={confirmEdit}>
          <Check aria-hidden="true" />
        </Button>
        <Button variant="ghost" size="icon-sm" aria-label="取消编辑" onClick={cancelEdit}>
          <X aria-hidden="true" />
        </Button>
      </ItemActions>
    </>
  );

  function actions(item: LabelDraftItem) {
    const disabled = saving || !!editing;
    function changeColor(colorToken: LabelColorToken) {
      setError('');
      setItems((current) =>
        current.map((row) => (row.id === item.id ? { ...row, colorToken } : row)),
      );
    }
    function remove() {
      setError('');
      setItems((current) => current.filter((row) => row.id !== item.id));
    }
    if (contact) {
      return (
        <ItemActions className="gap-0.5">
          <LabelColorMenu item={item} disabled={disabled} onChange={changeColor} />
          <DropdownMenu>
            <DropdownMenuTrigger
              disabled={disabled}
              render={
                <Button
                  variant="ghost"
                  size="icon-sm"
                  disabled={disabled}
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
                onClick={() => beginEdit(item)}
              />
              <WorkspaceMenuItem
                icon={Trash2}
                label="删除"
                aria-label={'删除' + item.name}
                variant="destructive"
                onClick={remove}
              />
            </WorkspaceMenuContent>
          </DropdownMenu>
        </ItemActions>
      );
    }

    const colorIndex = LABEL_COLOR_OPTIONS.findIndex((color) => color.token === item.colorToken);
    const colorLabel = LABEL_COLOR_OPTIONS[colorIndex]?.label ?? '默认';
    const nextColor =
      LABEL_COLOR_OPTIONS[(colorIndex + 1) % LABEL_COLOR_OPTIONS.length]?.token ?? 'blue';
    return (
      <ItemActions>
        <Button
          variant="ghost"
          size="xs"
          disabled={disabled}
          aria-label={`切换${item.name}颜色（当前：${colorLabel}）`}
          onClick={() => changeColor(nextColor)}
        >
          {colorLabel}
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={'重命名' + item.name}
          disabled={disabled}
          onClick={() => beginEdit(item)}
        >
          <Pencil className="size-3.5 text-muted-foreground" aria-hidden="true" />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={'删除' + item.name}
          disabled={disabled}
          onClick={remove}
        >
          <Trash2 className="size-3.5 text-muted-foreground" aria-hidden="true" />
        </Button>
      </ItemActions>
    );
  }

  return (
    <Modal
      title={contact ? '管理标签' : '管理工作区标签'}
      close={onClose}
      dismissDisabled={saving}
      footer={
        <DialogFooter>
          {!editing && error && (
            <small
              role="alert"
              className="min-w-0 self-center wrap-anywhere text-destructive sm:me-auto"
            >
              {error}
            </small>
          )}
          <Button type="button" variant="outline" disabled={saving} onClick={onClose}>
            取消
          </Button>
          <Button type="button" disabled={saving} onClick={() => void handleSave()}>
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
      <section aria-label="标签列表" className="flex min-w-0 flex-col gap-2">
        {contact && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="flex items-center gap-2 text-sm">
              全部标签<WorkspaceNavigationCount>{items.length}</WorkspaceNavigationCount>
            </h3>
            {addLabel}
          </div>
        )}
        {editing?.id === 'new' && (
          <Item variant="outline" size="xs" className="flex-nowrap gap-1.5">
            {editor}
          </Item>
        )}
        {!items.length && !editing && (
          <p className="py-4 text-center text-sm text-muted-foreground">暂无标签</p>
        )}
        <Sortable
          value={items}
          onValueChange={setItems}
          getItemValue={(item: LabelDraftItem) => item.id}
          className="flex min-w-0 flex-col gap-1.5"
        >
          {items.map((item) => (
            <SortableItem
              key={item.id}
              value={item.id}
              disabled={saving || (!!editing && editing.id !== item.id)}
            >
              <Item
                variant="outline"
                size={contact ? 'xs' : 'sm'}
                className="min-w-0 flex-nowrap gap-2"
              >
                {editing?.id === item.id ? (
                  editor
                ) : (
                  <>
                    <ItemMedia>
                      <SortableItemHandle
                        className="text-muted-foreground hover:text-foreground"
                        aria-label={'拖动排序 ' + item.name}
                      >
                        <GripVertical className="size-4" aria-hidden="true" />
                      </SortableItemHandle>
                    </ItemMedia>
                    <ItemContent className="min-w-0">
                      <LabelBadge item={item} />
                    </ItemContent>
                    {actions(item)}
                  </>
                )}
              </Item>
            </SortableItem>
          ))}
        </Sortable>
        {!contact && addLabel}
      </section>
    </Modal>
  );
}

function LabelSettingRow({ profile, contact = false }: LabelSettingsProps & { contact?: boolean }) {
  const { live, labels, isLoading, isError, refetch } = useWorkspaceLabels(profile);
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null);
  const exampleLabels = (usesExampleData(profile) ? exampleMailLabels() : []) as readonly string[];
  const count = live ? labels.length : exampleLabels.length;

  function close() {
    setTrigger(null);
    requestAnimationFrame(() => trigger?.focus({ preventScroll: true }));
  }

  return (
    <>
      <SettingsRow
        title={
          <div className="flex min-w-0 flex-col gap-2.5">
            <span className="flex items-center gap-2 font-medium">
              {contact ? '标签' : '可用标签'}
              {contact && !isError && !isLoading && (
                <WorkspaceNavigationCount>{count}</WorkspaceNavigationCount>
              )}
            </span>
            {isLoading ? (
              <div className="flex flex-wrap items-center gap-2" aria-label="正在读取标签">
                <Skeleton className="h-5 w-12" />
                <Skeleton className="h-5 w-16" />
                <Skeleton className="h-5 w-14" />
              </div>
            ) : count ? (
              <div className="flex flex-wrap items-center gap-2">
                {live
                  ? labels.map((item) => <LabelBadge key={item.id} item={item} />)
                  : exampleLabels.map((label) => (
                      <Badge key={label} variant="outline" size="lg">
                        {label}
                      </Badge>
                    ))}
              </div>
            ) : (
              contact && !isError && <small className="text-muted-foreground">暂无标签</small>
            )}
          </div>
        }
        description={
          isError
            ? '读取标签失败，请重试'
            : contact || isLoading
              ? undefined
              : live
                ? count
                  ? '邮件、会话与客户共享同一套工作区标签'
                  : '暂无标签，点击右侧管理添加'
                : count
                  ? '演示模式标签预览'
                  : '暂无标签'
        }
        loading={isLoading}
      >
        {isError ? (
          <Button type="button" variant="outline" size="sm" onClick={() => void refetch()}>
            重试
          </Button>
        ) : (
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label={contact ? '管理标签' : undefined}
            disabled={!live || isLoading}
            onClick={(event) => setTrigger(event.currentTarget)}
          >
            管理{contact && <ChevronRight aria-hidden="true" />}
          </Button>
        )}
      </SettingsRow>
      {trigger && live && (
        <LabelManageModal entries={labels} onClose={close} refetch={refetch} contact={contact} />
      )}
    </>
  );
}

export function ContactLabelsSetting({
  profile,
  accountEmail,
}: LabelSettingsProps & { accountEmail: string }) {
  return (
    <LabelSettingRow
      key={JSON.stringify([accountEmail, profile.dataSource, getMemoryCacheScope()])}
      profile={profile}
      contact
    />
  );
}

export function LabelSettings({ profile }: LabelSettingsProps) {
  return (
    <SettingsGroup id="workspace-mail-labels" title="工作区标签" icon={Tag}>
      <LabelSettingRow profile={profile} />
    </SettingsGroup>
  );
}
