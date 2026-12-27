import { useState, type ChangeEvent, type KeyboardEvent } from 'react';
import { GripVertical, Pencil, Plus, Tag, Trash2 } from 'lucide-react';
import type { LocalProfile } from '@/app/App';
import { Modal } from '@/components/common/Modal';
import { WorkspaceInput } from '@/components/common/WorkspaceField';
import { Badge } from '@/components/reui/badge';
import { Sortable, SortableItem, SortableItemHandle } from '@/components/reui/sortable';
import { Button } from '@/components/ui/button';
import { DialogFooter } from '@/components/ui/dialog';
import { Item, ItemActions, ItemContent, ItemMedia, ItemTitle } from '@/components/ui/item';
import { Separator } from '@/components/ui/separator';
import { usesExampleData } from '@/config/data-source';
import { exampleMailLabels } from '@/features/mail/data/mail-labels';
import { createId } from '@/lib/id';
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

function LabelManageModal({
  entries,
  onClose,
  onSave,
}: {
  entries: readonly WorkspaceLabel[];
  onClose: () => void;
  onSave: (
    items: LabelDraftItem[],
    onItemCreated: (tempId: string, createdId: string) => void,
  ) => Promise<void>;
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

  async function handleSave(): Promise<void> {
    if (saving) return;
    if (items.some((item) => !item.name.trim())) {
      setError('标签名称不能为空');
      return;
    }
    setSaving(true);
    setError('');
    try {
      await onSave(items, (tempId, createdId) => {
        setItems((current) =>
          current.map((entry) => (entry.id === tempId ? { ...entry, id: createdId } : entry)),
        );
      });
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
      setSaving(false);
    }
  }

  return (
    <Modal title="管理工作区标签" close={onClose} width="sm:max-w-lg">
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
              <SortableItem key={item.id} value={item.id}>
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
                      onClick={() => setEditingId(item.id)}
                    >
                      <Pencil className="size-3.5 text-muted-foreground" aria-hidden="true" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label={'删除' + item.name}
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
        <Separator />
        <DialogFooter>
          <Button type="button" variant="outline" radius="lg" disabled={saving} onClick={onClose}>
            取消
          </Button>
          <Button type="button" radius="lg" disabled={saving} onClick={() => void handleSave()}>
            {saving ? '保存中…' : '保存'}
          </Button>
        </DialogFooter>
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
          onSave={async (nextItems, onItemCreated) => {
            const existingMap = new Map(labels.map((entry) => [entry.id, entry]));
            const nextIds = new Set(nextItems.map((item) => item.id));
            for (const prev of labels) {
              if (!nextIds.has(prev.id)) {
                await deleteWorkspaceLabel(prev.id);
              }
            }
            const orderedIds: string[] = [];
            for (const item of nextItems) {
              const prev = existingMap.get(item.id);
              if (!prev) {
                const created = await createWorkspaceLabel({
                  name: item.name,
                  colorToken: item.colorToken,
                });
                onItemCreated(item.id, created.id);
                orderedIds.push(created.id);
              } else {
                if (prev.name !== item.name || prev.colorToken !== item.colorToken) {
                  await updateWorkspaceLabel(item.id, {
                    name: item.name,
                    colorToken: item.colorToken,
                  });
                }
                orderedIds.push(item.id);
              }
            }
            if (orderedIds.length > 0) {
              await reorderWorkspaceLabels(orderedIds);
            }
          }}
        />
      )}
    </SettingsGroup>
  );
}
