import { Spinner } from '@/components/ui/spinner';
import { useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react';
import { onlineManager } from '@tanstack/react-query';
import { GripVertical, Pencil, Plus, Tag, Trash2 } from 'lucide-react';
import type { LocalProfile } from '@/app/App';
import { Modal } from '@/components/common/Modal';
import { WorkspaceInput } from '@/components/common/WorkspaceField';
import { Badge } from '@/components/reui/badge';
import { Sortable, SortableItem, SortableItemHandle } from '@/components/reui/sortable';
import { Button } from '@/components/ui/button';
import { DialogFooter } from '@/components/ui/dialog';
import { Item, ItemActions, ItemContent, ItemMedia, ItemTitle } from '@/components/ui/item';
import { usesExampleData } from '@/config/data-source';
import { exampleMailLabels } from '@/features/mail/data/mail-labels';
import { createId } from '@/lib/id';
import { appQueryClient, getActiveCacheScopeKey, getMemoryCacheScope, queryKeys } from '@/lib/query-client';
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
  const wanted = draft.map(item => item.id).filter(id => current.has(id) || !before.has(id));
  const selected = new Set(wanted);
  // Creation already appends. Only a change in relative order needs a reorder request.
  const added = wanted.filter(id => !before.has(id));
  const initial = [...before.keys()].filter(id => selected.has(id)).concat(added);
  if (initial.every((id, i) => id === wanted[i])) return;
  const latest = [...current.keys()].filter(id => !before.has(id) || selected.has(id)).concat(added);
  const shared = latest.filter(id => selected.has(id));
  if (shared.every((id, i) => id === wanted[i])) return;
  if (shared.some((id, i) => id !== initial[i])) throw new Error(LABEL_CONFLICT);
  // Leave concurrent additions in their latest slots, including in the middle of the list.
  let index = 0;
  return latest.map(id => selected.has(id) ? wanted[index++] : id);
}

function LabelManageModal({
  entries,
  onClose,
  refetch,
}: {
  entries: readonly WorkspaceLabel[];
  onClose: () => void;
  refetch: ReturnType<typeof useWorkspaceLabels>['refetch'];
}) {
  const [items, setItems] = useState<LabelDraftItem[]>(() =>
    entries.map((entry) => ({
      id: entry.id,
      name: entry.name,
      colorToken: entry.colorToken,
    })),
  );
  const [editingId, setEditingId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [scope] = useState(getMemoryCacheScope);
  // Advance only for confirmed writes. A background refresh must never become the draft baseline.
  const baseline = useRef(items);
  const savingRef = useRef(false);
  useEffect(() => () => { savingRef.current = false; }, []);

  async function handleSave(): Promise<void> {
    if (savingRef.current) return;
    if (items.some((item) => !item.name.trim())) {
      setError('标签名称不能为空');
      return;
    }
    const draft = items.map(item => ({ ...item, name: item.name.trim() }));
    if (draft.length === baseline.current.length && draft.every((item, i) => sameLabel(item, baseline.current[i]))) {
      onClose();
      return;
    }
    const before = new Map(baseline.current.map(item => [item.id, item]));
    const checkSession = () => {
      if (!savingRef.current || scope !== getMemoryCacheScope()) throw new Error('账号已切换，请重新打开标签管理');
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
      return new Map(query.data.map(item => [item.id, item]));
    };
    savingRef.current = true;
    setSaving(true);
    setError('');
    try {
      checkSession();
      await refetch({ throwOnError: true });
      const current = latest();
      const retained = new Set(draft.map(item => item.id));
      const removed = [...before.values()].filter(item => !retained.has(item.id));
      // Check all conflicts before the first destructive write.
      for (const item of removed) {
        const live = current.get(item.id);
        if (live && !sameLabel(item, live)) throw new Error(LABEL_CONFLICT);
      }
      for (const item of draft) {
        const prev = before.get(item.id);
        if (prev) labelPatch(prev, item, current.get(item.id));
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
          const created = await createWorkspaceLabel({ name: item.name, colorToken: item.colorToken });
          const tempId = item.id;
          item.id = created.id;
          before.set(created.id, created);
          setItems(rows => rows.map(row => row.id === tempId ? created : row));
          setEditingId(id => id === tempId ? created.id : id);
        } else if (!sameLabel(prev, item)) {
          const patch = labelPatch(prev, item, latest().get(item.id));
          if (patch.name || patch.colorToken) await updateWorkspaceLabel(item.id, patch);
          before.set(item.id, item);
        }
      }
      const order = needsReorder && labelOrder(before, draft, latest());
      if (order) await reorderWorkspaceLabels(order);
      onClose();
    } catch (reason: unknown) {
      const code = (reason as { code?: string; message?: string } | null)?.code;
      if (code === 'label_in_use') {
        setError('部分已删除标签正在被邮件、会话或客户使用，无法删除');
      } else if (code === 'label_name_duplicate') {
        setError('存在重复的标签名称，请修改后重试');
      } else {
        setError((reason instanceof Error ? reason.message : '') || '未能保存标签');
      }
    } finally {
      baseline.current = [...before.values()];
      savingRef.current = false;
      setSaving(false);
    }
  }

  return (
    <Modal
      title="管理工作区标签"
      close={onClose}
      dismissDisabled={saving}
      width="sm:max-w-lg"
      footer={
        <DialogFooter>
          <Button type="button" variant="outline" radius="lg" disabled={saving} onClick={onClose}>
            取消
          </Button>
          <Button type="button" radius="lg" disabled={saving} onClick={() => void handleSave()}>
            {saving ? <><Spinner aria-hidden="true" />保存中…</> : '保存'}
          </Button>
        </DialogFooter>
      }
    >
      <div className="flex flex-col gap-3">
        <Sortable
          value={items}
          onValueChange={setItems}
          getItemValue={(item: LabelDraftItem) => item.id}
          className="flex flex-col gap-2"
        >
          {items.map((item) => {
            const colorIdx = LABEL_COLOR_OPTIONS.findIndex((c) => c.token === item.colorToken);
            const nextColor =
              LABEL_COLOR_OPTIONS[(colorIdx + 1) % LABEL_COLOR_OPTIONS.length]?.token ?? 'blue';
            const colorLabel =
              LABEL_COLOR_OPTIONS.find((c) => c.token === item.colorToken)?.label ?? '默认';
            return (
              <SortableItem key={item.id} value={item.id} disabled={saving}>
                <Item variant="outline" size="sm">
                  <ItemMedia>
                    <SortableItemHandle className="text-muted-foreground hover:text-foreground">
                      <GripVertical className="size-4" aria-hidden="true" />
                    </SortableItemHandle>
                  </ItemMedia>
                  <ItemContent className="min-w-0">
                    {editingId === item.id ? (
                      <WorkspaceInput
                        aria-label="标签名称"
                        disabled={saving}
                        className="h-7 rounded-[var(--radius-lg)]"
                        value={item.name}
                        onChange={(event: ChangeEvent<HTMLInputElement>) => {
                          setError('');
                          setItems((current) =>
                            current.map((entry) =>
                              entry.id === item.id ? { ...entry, name: event.target.value } : entry,
                            ),
                          );
                        }}
                        onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
                          if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
                          event.preventDefault();
                          setEditingId(null);
                        }}
                      />
                    ) : (
                      <ItemTitle className="flex items-center gap-2 truncate">
                        <Badge
                          variant={resolveLabelBadgeVariant(item.colorToken)}
                          size="lg"
                        >
                          {item.name || '未命名'}
                        </Badge>
                      </ItemTitle>
                    )}
                  </ItemContent>
                  <ItemActions>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      disabled={saving}
                      aria-label={`切换${item.name || '标签'}颜色（当前：${colorLabel}）`}
                      onClick={() => {
                        setError('');
                        setItems((current) =>
                          current.map((entry) =>
                            entry.id === item.id ? { ...entry, colorToken: nextColor } : entry,
                          ),
                        );
                      }}
                    >
                      {colorLabel}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label={'重命名' + item.name}
                      disabled={saving}
                      onClick={() => setEditingId(item.id)}
                    >
                      <Pencil className="size-3.5 text-muted-foreground" aria-hidden="true" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label={'删除' + item.name}
                      disabled={saving}
                      onClick={() => {
                        setError('');
                        setItems((current) => current.filter(({ id }) => id !== item.id));
                      }}
                    >
                      <Trash2 className="size-3.5 text-muted-foreground" aria-hidden="true" />
                    </Button>
                  </ItemActions>
                </Item>
              </SortableItem>
            );
          })}
        </Sortable>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="w-full border-dashed text-muted-foreground"
          disabled={saving}
          onClick={() => {
            const id = createId('lbl');
            setItems((current) => [...current, { id, name: '', colorToken: 'blue' }]);
            setEditingId(id);
            setError('');
          }}
        >
          <Plus className="size-3.5" aria-hidden="true" />
          添加标签
        </Button>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
      </div>
    </Modal>
  );
}

export function LabelSettings({ profile }: LabelSettingsProps) {
  const { live, labels, isLoading, isError, refetch } = useWorkspaceLabels(profile);
  const [managing, setManaging] = useState(false);
  const exampleLabels = (usesExampleData(profile) ? exampleMailLabels() : []) as readonly string[];

  return (
    <SettingsGroup id="workspace-mail-labels" title="工作区标签" icon={Tag}>
      <SettingsRow
        title={
          <div>
            <span>可用标签</span>
            {live && !isLoading && !isError && labels.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {labels.map((label) => (
                  <Badge
                    key={label.id}
                    variant={resolveLabelBadgeVariant(label.colorToken)}
                    size="lg"
                  >
                    {label.name}
                  </Badge>
                ))}
              </div>
            )}
            {!live && exampleLabels.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {exampleLabels.map((label) => (
                  <Badge key={label} variant="outline" size="lg">
                    {label}
                  </Badge>
                ))}
              </div>
            )}
          </div>
        }
        description={
          live
            ? isLoading
              ? '正在读取工作区标签…'
              : isError
                ? '读取标签失败，请重试'
                : labels.length
                  ? '邮件、会话与客户共享同一套工作区标签'
                  : '暂无标签，点击右侧管理添加'
            : exampleLabels.length
              ? '演示模式标签预览'
              : '暂无标签'
        }
      >
        {live && isError ? (
          <Button type="button" variant="outline" size="sm" onClick={() => void refetch()}>
            重试
          </Button>
        ) : (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!live || isLoading}
            onClick={() => setManaging(true)}
          >
            管理
          </Button>
        )}
      </SettingsRow>
      {managing && live && (
        <LabelManageModal
          entries={labels}
          onClose={() => setManaging(false)}
          refetch={refetch}
        />
      )}
    </SettingsGroup>
  );
}
